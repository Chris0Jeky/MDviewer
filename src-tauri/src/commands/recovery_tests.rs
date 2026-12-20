use super::*;

fn setup() -> (tempfile::TempDir, RecoveryPaths) {
    let root = tempfile::tempdir().unwrap();
    let paths = RecoveryPaths::under(root.path());
    (root, paths)
}

fn doc(id: &str, text: &str) -> DocumentIn {
    DocumentIn {
        id: id.into(),
        name: format!("{id}.md"),
        snapshot_ms: 7,
        text: text.into(),
    }
}

fn ready(view: StartView) -> (u64, Vec<KeptEntry>) {
    match view {
        StartView::Ready { epoch, entries } => (epoch, entries),
        other => panic!("expected Ready, got {other:?}"),
    }
}

/// Stage and publish `documents` with nothing carried, as one run's writer does.
fn write(recovery: &mut Recovery, paths: &RecoveryPaths, epoch: u64, documents: &[DocumentIn]) {
    let stage = recovery.stage(paths, epoch, documents, &[]).unwrap();
    assert!(
        recovery
            .publish(paths, epoch, stage, true, false)
            .unwrap()
            .published
    );
}

fn kept(paths: &RecoveryPaths) -> Vec<(String, Vec<u8>)> {
    recovery::enumerate(&paths.dir)
        .unwrap()
        .entries
        .into_iter()
        .map(|entry| (entry.id, entry.source))
        .collect()
}

#[test]
fn the_default_is_on_with_the_notice_unseen_and_reading_it_writes_nothing() {
    let (root, paths) = setup();
    let view = Recovery::default().setting(&paths);
    assert!(view.enabled && !view.notice_seen && view.persisted);
    assert_eq!(fs::read_dir(root.path()).unwrap().count(), 0);
}

#[test]
fn a_started_writer_publishes_only_what_its_policy_lets_through() {
    let (_root, paths) = setup();
    let mut recovery = Recovery::default();
    let (epoch, entries) = ready(recovery.start(&paths));
    assert!(entries.is_empty());
    write(&mut recovery, &paths, epoch, &[doc("a", "héllo\r\nwörld")]);
    assert_eq!(
        kept(&paths),
        [("a".into(), "héllo\r\nwörld".as_bytes().to_vec())]
    );
    // A generation the policy ruled stale is abandoned: the previous one stands, and no
    // payload of the abandoned one is left behind.
    let stage = recovery
        .stage(&paths, epoch, &[doc("a", "discarded")], &[])
        .unwrap();
    let result = recovery
        .publish(&paths, epoch, stage, false, false)
        .unwrap();
    assert!(!result.published);
    assert_eq!(
        kept(&paths),
        [("a".into(), "héllo\r\nwörld".as_bytes().to_vec())]
    );
    let payloads = fs::read_dir(&paths.dir)
        .unwrap()
        .filter(|item| {
            let name = item.as_ref().unwrap().file_name();
            name.to_string_lossy().starts_with("p-")
        })
        .count();
    assert_eq!(payloads, 1);
}

#[test]
fn a_stage_or_publish_from_an_older_epoch_is_refused() {
    let (_root, paths) = setup();
    let mut recovery = Recovery::default();
    let (old, _) = ready(recovery.start(&paths));
    let stage = recovery
        .stage(&paths, old, &[doc("a", "one")], &[])
        .unwrap();
    // A page reload starts again: the old page's stage is gone and its epoch is stale.
    let (epoch, _) = ready(recovery.start(&paths));
    assert_ne!(epoch, old);
    assert_eq!(
        recovery.publish(&paths, old, stage, true, false),
        Err(STALE)
    );
    assert_eq!(
        recovery.stage(&paths, old, &[doc("a", "two")], &[]),
        Err(STALE)
    );
    assert_eq!(
        recovery::enumerate(&paths.dir).unwrap().manifest,
        ManifestState::Empty
    );
}

#[test]
fn a_newer_stage_replaces_the_one_before_it() {
    let (_root, paths) = setup();
    let mut recovery = Recovery::default();
    let (epoch, _) = ready(recovery.start(&paths));
    let first = recovery
        .stage(&paths, epoch, &[doc("a", "first")], &[])
        .unwrap();
    let second = recovery
        .stage(&paths, epoch, &[doc("a", "second")], &[])
        .unwrap();
    assert_eq!(
        recovery.publish(&paths, epoch, first, true, false),
        Err(STALE)
    );
    recovery
        .publish(&paths, epoch, second, true, false)
        .unwrap();
    assert_eq!(kept(&paths), [("a".into(), b"second".to_vec())]);
}

#[test]
fn undecided_entries_from_an_earlier_run_are_listed_and_carried_unchanged() {
    let (_root, paths) = setup();
    {
        let mut earlier = Recovery::default();
        let (epoch, _) = ready(earlier.start(&paths));
        write(&mut earlier, &paths, epoch, &[doc("old", "from the crash")]);
        // The earlier process ends without a clean exit; dropping it releases the lock.
    }
    let mut recovery = Recovery::default();
    let (epoch, entries) = ready(recovery.start(&paths));
    assert_eq!(
        entries,
        [KeptEntry {
            id: "old".into(),
            bytes: 14,
            snapshot_ms: 7
        }]
    );
    let stage = recovery
        .stage(&paths, epoch, &[doc("new", "this run")], &["old".into()])
        .unwrap();
    recovery.publish(&paths, epoch, stage, true, false).unwrap();
    assert_eq!(
        kept(&paths),
        [
            ("new".into(), b"this run".to_vec()),
            ("old".into(), b"from the crash".to_vec())
        ]
    );
    // A carried id that is not on disk is never invented.
    assert_eq!(
        recovery.stage(&paths, epoch, &[], &["missing".into()]),
        Err(DAMAGED)
    );
}

#[test]
fn damaged_copies_pause_recovery_and_are_never_written_over() {
    let (_root, paths) = setup();
    fs::create_dir_all(&paths.dir).unwrap();
    fs::write(paths.dir.join("manifest.json"), b"{not json").unwrap();
    let mut recovery = Recovery::default();
    assert_eq!(
        recovery.start(&paths),
        StartView::Paused {
            reason: Paused::Damaged
        }
    );
    assert_eq!(
        fs::read(paths.dir.join("manifest.json")).unwrap(),
        b"{not json"
    );
}

#[test]
fn a_second_process_pauses_and_cannot_delete_from_under_the_first() {
    let (_root, paths) = setup();
    let mut first = Recovery::default();
    let (epoch, _) = ready(first.start(&paths));
    write(&mut first, &paths, epoch, &[doc("a", "kept")]);
    let mut second = Recovery::default();
    assert_eq!(
        second.start(&paths),
        StartView::Paused {
            reason: Paused::LockHeld
        }
    );
    // Turning recovery off in the second process records "off" but deletes nothing it does
    // not hold, and says so.
    let view = second.set(&paths, Some(false), None);
    assert_eq!(view.deletion, Deletion::Failed);
    assert_eq!(kept(&paths), [("a".into(), b"kept".to_vec())]);
}

#[test]
fn turning_recovery_off_revokes_first_then_deletes_the_directory() {
    let (root, paths) = setup();
    let mut recovery = Recovery::default();
    let (epoch, _) = ready(recovery.start(&paths));
    write(&mut recovery, &paths, epoch, &[doc("a", "secret edits")]);
    let stage = recovery
        .stage(&paths, epoch, &[doc("a", "late")], &[])
        .unwrap();
    let view = recovery.set(&paths, Some(false), None);
    assert_eq!(
        view,
        SettingView {
            enabled: false,
            notice_seen: true,
            persisted: true,
            deletion: Deletion::Done
        }
    );
    assert!(!present(&paths.dir), "the recovery directory is gone");
    // A late completion cannot recreate it.
    assert_eq!(
        recovery.publish(&paths, epoch, stage, true, false),
        Err(STALE)
    );
    assert_eq!(
        recovery.stage(&paths, epoch, &[doc("a", "x")], &[]),
        Err(STALE)
    );
    // While off, starting creates nothing.
    assert_eq!(
        recovery.start(&paths),
        StartView::Off {
            deletion: Deletion::None
        }
    );
    assert!(!present(&paths.dir));
    let names: Vec<String> = fs::read_dir(root.path())
        .unwrap()
        .map(|item| item.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(names, [SETTINGS_FILE]);
    let stored = fs::read_to_string(&paths.settings).unwrap();
    assert!(
        !stored.contains("secret"),
        "the setting holds no text: {stored}"
    );
}

#[test]
fn a_turn_off_interrupted_by_a_crash_finishes_at_the_next_start() {
    let (_root, paths) = setup();
    {
        let mut earlier = Recovery::default();
        let (epoch, _) = ready(earlier.start(&paths));
        write(&mut earlier, &paths, epoch, &[doc("a", "edits")]);
    }
    // "Off" was written, then the process died before deleting.
    paths
        .write_setting(SettingsFile {
            version: SETTINGS_VERSION,
            off: true,
            notice_seen: true,
        })
        .unwrap();
    assert_eq!(
        Recovery::default().start(&paths),
        StartView::Off {
            deletion: Deletion::Done
        }
    );
    assert!(!present(&paths.dir));
}

#[test]
fn an_unreadable_setting_keeps_recovery_off_and_deletes_nothing() {
    let (_root, paths) = setup();
    {
        let mut earlier = Recovery::default();
        let (epoch, _) = ready(earlier.start(&paths));
        write(&mut earlier, &paths, epoch, &[doc("a", "edits")]);
    }
    fs::write(&paths.settings, b"garbage").unwrap();
    let mut recovery = Recovery::default();
    assert!(!recovery.setting(&paths).enabled);
    assert_eq!(
        recovery.start(&paths),
        StartView::Off {
            deletion: Deletion::None
        }
    );
    assert_eq!(kept(&paths), [("a".into(), b"edits".to_vec())]);
    // Turning it on again writes a readable file.
    assert!(recovery.set(&paths, Some(true), None).enabled);
    assert!(recovery.setting(&paths).enabled);
}

#[test]
fn the_notice_is_answered_once_and_stays_answered() {
    let (_root, paths) = setup();
    let mut recovery = Recovery::default();
    let view = recovery.set(&paths, None, Some(true));
    assert!(view.enabled && view.notice_seen && view.persisted);
    assert_eq!(view.deletion, Deletion::None);
    assert!(
        !present(&paths.dir),
        "answering the notice writes no recovery file"
    );
    assert!(recovery.setting(&paths).notice_seen);
}

#[test]
fn a_clean_exit_with_nothing_undecided_deletes_the_directory() {
    let (_root, paths) = setup();
    let mut recovery = Recovery::default();
    let (epoch, _) = ready(recovery.start(&paths));
    write(&mut recovery, &paths, epoch, &[doc("a", "saved later")]);
    let stage = recovery.stage(&paths, epoch, &[], &[]).unwrap();
    assert!(
        recovery
            .publish(&paths, epoch, stage, true, true)
            .unwrap()
            .published
    );
    assert!(!present(&paths.dir));
}

#[test]
fn a_clean_exit_keeps_undecided_entries_and_releases_the_lock() {
    let (_root, paths) = setup();
    {
        let mut earlier = Recovery::default();
        let (epoch, _) = ready(earlier.start(&paths));
        write(&mut earlier, &paths, epoch, &[doc("old", "undecided")]);
    }
    let mut recovery = Recovery::default();
    let (epoch, _) = ready(recovery.start(&paths));
    // Every generation of this run carries the undecided entry, as the policy's tickets do.
    let stage = recovery
        .stage(&paths, epoch, &[doc("mine", "this run")], &["old".into()])
        .unwrap();
    recovery.publish(&paths, epoch, stage, true, false).unwrap();
    let stage = recovery.stage(&paths, epoch, &[], &["old".into()]).unwrap();
    recovery.publish(&paths, epoch, stage, true, true).unwrap();
    assert_eq!(kept(&paths), [("old".into(), b"undecided".to_vec())]);
    // Nothing writes after the final generation, and another process may now take the lock.
    assert_eq!(recovery.stage(&paths, epoch, &[], &[]), Err(STALE));
    RecoveryLock::acquire(&paths.dir).unwrap();
}

#[test]
fn a_generation_over_the_bounds_pauses_for_capacity() {
    let (_root, paths) = setup();
    let mut recovery = Recovery::default();
    let (epoch, _) = ready(recovery.start(&paths));
    let many: Vec<DocumentIn> = (0..33).map(|n| doc(&format!("d{n}"), "x")).collect();
    assert_eq!(recovery.stage(&paths, epoch, &many, &[]), Err(CAPACITY));
    assert_eq!(
        recovery::enumerate(&paths.dir).unwrap().manifest,
        ManifestState::Empty
    );
}

#[test]
fn the_webview_cannot_name_a_file_or_add_fields() {
    let refused = serde_json::from_str::<DocumentIn>(
        r#"{"id":"a","name":"a.md","snapshotMs":1,"text":"t","path":"C:\\x"}"#,
    );
    assert!(refused.is_err());
    let (_root, paths) = setup();
    let mut recovery = Recovery::default();
    let (epoch, _) = ready(recovery.start(&paths));
    // An id that is not a plain token is refused by the store before anything is written.
    assert_eq!(
        recovery.stage(&paths, epoch, &[doc("../x", "t")], &[]),
        Err(FAILED)
    );
}
