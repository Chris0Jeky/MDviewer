use super::*;
use std::time::Instant;

fn store() -> (tempfile::TempDir, PathBuf) {
    let root = tempfile::tempdir().unwrap();
    let dir = root.path().join("recovery");
    (root, dir)
}

fn entry<'a>(id: &'a str, name: &'a str, source: &'a [u8]) -> EntryInput<'a> {
    EntryInput {
        id,
        name,
        snapshot_ms: 1_766_000_000_000,
        source,
    }
}

fn ids(enumeration: &Enumeration) -> Vec<&str> {
    enumeration
        .entries
        .iter()
        .map(|entry| entry.id.as_str())
        .collect()
}

fn manifest_json(dir: &Path) -> serde_json::Value {
    serde_json::from_slice(&fs::read(dir.join(MANIFEST)).unwrap()).unwrap()
}

fn write_manifest_json(dir: &Path, value: &serde_json::Value) {
    fs::write(dir.join(MANIFEST), serde_json::to_vec(value).unwrap()).unwrap();
}

/// Files in the directory other than the lock, sorted.
fn listing(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = fs::read_dir(dir)
        .unwrap()
        .map(|item| item.unwrap().file_name().to_string_lossy().into_owned())
        .filter(|name| name != LOCK)
        .collect();
    names.sort();
    names
}

#[test]
fn a_generation_round_trips_exact_bytes() {
    let (_root, dir) = store();
    let lock = RecoveryLock::acquire(&dir).unwrap();
    let unicode = "# Caf\u{e9} \u{6587}\u{4ef6}\r\nLine two\r\n\u{1F600}\r\n".as_bytes();
    // The third entry fills the generation exactly to its bound.
    let at_bound = vec![b'x'; (MAX_GENERATION_BYTES as usize) - unicode.len()];
    let generation = write_generation(
        &lock,
        &[
            entry("empty", "Untitled", b""),
            entry("unicode", "caf\u{e9}.md", unicode),
            entry("bound", "big.md", &at_bound),
        ],
    )
    .unwrap();
    assert_eq!(
        generation,
        Written {
            generation: 1,
            leftovers: vec![]
        }
    );
    let found = on_disk(&dir).unwrap();
    assert_eq!(found.manifest, ManifestState::Valid { generation: 1 });
    assert!(found.damaged.is_empty());
    assert_eq!(ids(&found), ["empty", "unicode", "bound"]);
    assert_eq!(found.entries[0].source, b"");
    assert_eq!(found.entries[1].source, unicode);
    assert_eq!(found.entries[1].name, "caf\u{e9}.md");
    assert_eq!(found.entries[2].source.len(), at_bound.len());
    assert!(found.entries[2].source == at_bound);
    assert_eq!(found.entries[1].snapshot_ms, 1_766_000_000_000);
    // Payload names are random and carry nothing of the document.
    for item in listing(&dir) {
        assert!(item == MANIFEST || valid_payload_name(&item), "{item}");
    }
}

#[test]
fn a_new_generation_replaces_the_old_one_and_its_files() {
    let (_root, dir) = store();
    let lock = RecoveryLock::acquire(&dir).unwrap();
    write_generation(
        &lock,
        &[entry("a", "a.md", b"first"), entry("b", "b.md", b"second")],
    )
    .unwrap();
    assert_eq!(
        write_generation(&lock, &[entry("a", "a.md", b"edited")])
            .unwrap()
            .generation,
        2
    );
    let found = on_disk(&dir).unwrap();
    assert_eq!(ids(&found), ["a"]);
    assert_eq!(found.entries[0].source, b"edited");
    // The previous generation's payloads were removed after the new manifest was published.
    assert_eq!(listing(&dir).len(), 2, "{:?}", listing(&dir));
}

#[test]
fn a_write_stopped_before_the_manifest_keeps_the_previous_generation() {
    let (_root, dir) = store();
    let lock = RecoveryLock::acquire(&dir).unwrap();
    write_generation(&lock, &[entry("a", "a.md", b"kept")]).unwrap();
    // Payloads written and flushed, then the process stops before publishing.
    let (staged, _) = stage_payloads(
        &lock,
        &[entry("a", "a.md", b"lost"), entry("b", "b.md", b"lost too")],
        &[],
    )
    .unwrap();
    let found = on_disk(&dir).unwrap();
    assert_eq!(found.manifest, ManifestState::Valid { generation: 1 });
    assert_eq!(ids(&found), ["a"]);
    assert_eq!(found.entries[0].source, b"kept");
    // Stopping after the manifest instead: the new generation is the one enumerated, even
    // before the old files are collected.
    publish_manifest(&lock, staged, &mut Patience::none()).unwrap();
    let found = on_disk(&dir).unwrap();
    assert_eq!(found.manifest, ManifestState::Valid { generation: 2 });
    assert_eq!(ids(&found), ["a", "b"]);
    assert_eq!(found.entries[0].source, b"lost");
    // The next write collects the leftovers.
    write_generation(&lock, &[entry("c", "c.md", b"c")]).unwrap();
    assert_eq!(listing(&dir).len(), 2);
}

/// #197 R5: typing in a small note beside a 20 MB undecided copy wrote 180 MB in 41 s, because
/// every generation wrote every payload again.
#[test]
fn an_unchanged_entry_keeps_its_payload_file() {
    let (_root, dir) = store();
    let lock = RecoveryLock::acquire(&dir).unwrap();
    let file_of = |id: &str| {
        let manifest = manifest_json(&dir);
        let entries = manifest["entries"].as_array().unwrap();
        let entry = entries.iter().find(|entry| entry["id"] == id).unwrap();
        entry["file"].as_str().unwrap().to_owned()
    };
    write_generation(
        &lock,
        &[entry("big", "big.md", b"same"), entry("a", "a.md", b"one")],
    )
    .unwrap();
    let (big, a) = (file_of("big"), file_of("a"));
    let next = [
        entry("big", "renamed.md", b"same"),
        entry("a", "a.md", b"two"),
    ];
    // An abandoned stage removes only what it wrote.
    let staged = stage(&lock, &next, &[]).unwrap();
    assert_eq!(abandon(&lock, staged), Vec::<String>::new());
    assert_eq!(ids(&on_disk(&dir).unwrap()), ["big", "a"]);
    write_generation(&lock, &next).unwrap();
    assert_eq!(file_of("big"), big);
    assert_ne!(file_of("a"), a);
    let found = on_disk(&dir).unwrap();
    assert_eq!(found.entries[0].name, "renamed.md");
    assert_eq!(found.entries[1].source, b"two");
    assert_eq!(listing(&dir).len(), 3);
    // Damaged on disk meanwhile (same length): written again, not carried on.
    fs::write(dir.join(&big), b"SAME").unwrap();
    write_generation(&lock, &next).unwrap();
    assert_ne!(file_of("big"), big);
    assert_eq!(on_disk(&dir).unwrap().entries[0].source, b"same");
    // The same bytes under another id get their own file.
    write_generation(
        &lock,
        &[entry("big", "b.md", b"same"), entry("c", "c.md", b"same")],
    )
    .unwrap();
    assert_ne!(file_of("big"), file_of("c"));
}

/// #197 R5: a process that dies while writing leaves its payloads. Before the fix they counted
/// against the cap until a write was published, so a few crashes left recovery refusing every one.
#[test]
fn payloads_of_crashed_writes_never_fill_the_cap() {
    for published_before in [true, false] {
        let (_root, dir) = store();
        let lock = RecoveryLock::acquire(&dir).unwrap();
        if published_before {
            write_generation(&lock, &[entry("a", "a.md", b"kept")]).unwrap();
        }
        let big = vec![b'x'; MAX_GENERATION_BYTES as usize];
        for crash in 0..6 {
            // Written and flushed, then the process ends before it can publish or abandon.
            let staged = stage_payloads(&lock, &[entry("big", "big.md", &big)], &[]);
            assert!(
                staged.is_ok(),
                "write {crash} was refused: {:?}",
                staged.err()
            );
            assert!(disk_usage(&dir).unwrap() <= MAX_DISK_BYTES);
        }
        let found = on_disk(&dir).unwrap();
        assert_eq!(ids(&found).len(), usize::from(published_before));
        write_generation(&lock, &[entry("big", "big.md", &big)]).unwrap();
        assert_eq!(listing(&dir).len(), 2, "{:?}", listing(&dir));
    }
}

#[test]
fn unpublished_payloads_are_kept_while_the_manifest_is_damaged_or_not_durable() {
    let (_root, dir) = store();
    let lock = RecoveryLock::acquire(&dir).unwrap();
    write_generation(&lock, &[entry("a", "a.md", b"first")]).unwrap();
    let old = listing(&dir);
    // Published but not flushed: a power cut could still bring back the manifest naming `old`.
    FAIL_SYNC.with(|fail| fail.set(Some(SyncPoint::AfterPublish)));
    let written = write_generation(&lock, &[entry("a", "a.md", b"second")]);
    assert!(matches!(written, Err(RecoveryError::NotDurable { .. })));
    FAIL_SYNC.with(|fail| fail.set(Some(SyncPoint::BeforeCollect)));
    let staged = stage(&lock, &[entry("a", "a.md", b"third")], &[]).unwrap();
    FAIL_SYNC.with(|fail| fail.set(None));
    assert!(old.iter().all(|name| dir.join(name).exists()));
    abandon(&lock, staged);
    // A damaged manifest: its payloads are not known to be unreferenced.
    fs::write(dir.join(MANIFEST), b"{ damaged").unwrap();
    let before = listing(&dir);
    let staged = stage(&lock, &[entry("a", "a.md", b"fourth")], &[]).unwrap();
    assert!(before.iter().all(|name| dir.join(name).exists()));
    abandon(&lock, staged);
}

/// A really full volume (#197 R5). `MDVIEWER_FULL_DISK_DIR` names a folder on a small volume made
/// for this test (the Windows Desktop workflow mounts one); it is filled and emptied again.
#[test]
#[ignore = "needs a small volume in MDVIEWER_FULL_DISK_DIR"]
fn a_full_volume_keeps_the_previous_generation_and_recovers() {
    let root =
        PathBuf::from(std::env::var_os("MDVIEWER_FULL_DISK_DIR").expect("the folder is set"));
    let dir = root.join("recovery");
    let lock = RecoveryLock::acquire(&dir).unwrap();
    write_generation(&lock, &[entry("a", "a.md", b"kept")]).unwrap();
    let before = listing(&dir);
    let filler = root.join("filler.bin");
    let mut out = File::create(&filler).unwrap();
    let block = vec![b'f'; 64 * 1024];
    let mut filled = 0u64;
    while out.write_all(&block).is_ok() {
        filled += block.len() as u64;
        assert!(filled < 1024 * 1024 * 1024, "this volume is not small");
    }
    // Leave room for part of a payload, so the write fails in the middle of one.
    out.set_len(filled - 2 * 1024 * 1024).unwrap();
    out.sync_all().unwrap();
    let big = vec![b'b'; 8 * 1024 * 1024];
    for _ in 0..3 {
        let result = write_generation(
            &lock,
            &[entry("a", "a.md", b"newer"), entry("big", "big.md", &big)],
        );
        assert!(matches!(result, Err(RecoveryError::Io(_))), "{result:?}");
        // The half-written payloads do not stay on the full volume.
        assert_eq!(listing(&dir), before);
        assert_eq!(on_disk(&dir).unwrap().entries[0].source, b"kept");
    }
    drop(out);
    fs::remove_file(&filler).unwrap();
    write_generation(&lock, &[entry("big", "big.md", &big)]).unwrap();
    assert!(on_disk(&dir).unwrap().entries[0].source == big);
    delete_all(&lock).unwrap();
}

/// A backup or sync tool can move the manifest away for a moment.
#[test]
fn a_manifest_that_was_moved_away_costs_no_payload() {
    let (_root, dir) = store();
    let lock = RecoveryLock::acquire(&dir).unwrap();
    write_generation(&lock, &[entry("a", "a.md", b"kept")]).unwrap();
    let away = dir.join("away");
    let staged = stage(&lock, &[entry("b", "b.md", b"new")], &[]).unwrap();
    fs::rename(dir.join(MANIFEST), &away).unwrap();
    // Nor does a write that was already staged.
    let refused = publish(&lock, staged);
    assert!(matches!(refused, Err(RecoveryError::Io(_))));
    collect_unpublished(&lock);
    // No write replaces it: this lock knows that there was one.
    for carried in [&["a".to_owned()][..], &[]] {
        let refused = stage(&lock, &[entry("b", "b.md", b"new")], carried);
        assert!(matches!(refused, Err(RecoveryError::Io(_))));
    }
    assert!(!dir.join(MANIFEST).exists());
    // Reading the folder says so, instead of reporting that nothing was kept.
    assert!(matches!(on_disk(&dir), Err(RecoveryError::Io(_))));
    fs::rename(&away, dir.join(MANIFEST)).unwrap();
    let found = on_disk(&dir).unwrap();
    assert_eq!(found.entries[0].source, b"kept");
}

/// A backup can also put an older manifest back, or move a payload away for a moment.
#[test]
fn an_older_manifest_put_back_costs_no_payload() {
    let (_root, dir) = store();
    let lock = RecoveryLock::acquire(&dir).unwrap();
    let (old, away) = (dir.join("old"), dir.join("away"));
    write_generation(&lock, &[entry("a", "a.md", b"first")]).unwrap();
    fs::copy(dir.join(MANIFEST), &old).unwrap();
    write_generation(&lock, &[entry("a", "a.md", b"kept")]).unwrap();
    fs::rename(dir.join(MANIFEST), &away).unwrap();
    fs::rename(&old, dir.join(MANIFEST)).unwrap();
    let carried = ["a".to_owned()];
    for carried in [&carried[..], &[]] {
        let refused = stage(&lock, &[entry("c", "c.md", b"new")], carried);
        assert!(matches!(refused, Err(RecoveryError::Io(_))));
    }
    collect_unpublished(&lock);
    assert!(collect_garbage(&lock).is_empty());
    assert!(matches!(enumerate(&lock), Err(RecoveryError::Io(_))));
    fs::rename(&away, dir.join(MANIFEST)).unwrap();
    assert_eq!(on_disk(&dir).unwrap().entries[0].source, b"kept");

    let payload = fs::read_dir(&dir)
        .unwrap()
        .map(|item| item.unwrap().path())
        .find(|path| {
            path.file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with(PAYLOAD_PREFIX)
        })
        .unwrap();
    fs::rename(&payload, &away).unwrap();
    let staged = stage(&lock, &[entry("c", "c.md", b"new")], &carried).unwrap();
    publish(&lock, staged).unwrap();
    fs::rename(&away, &payload).unwrap();
    assert_eq!(on_disk(&dir).unwrap().entries.len(), 2);
}

/// A full folder is refused before anything is written, the first manifest included.
#[test]
fn a_new_folder_over_the_cap_gets_no_manifest() {
    let (_root, dir) = store();
    let lock = RecoveryLock::acquire(&dir).unwrap();
    let filler = File::create(dir.join("not-ours")).unwrap();
    filler.set_len(MAX_DISK_BYTES).unwrap();
    let refused = write_generation(&lock, &[entry("a", "a.md", b"text")]);
    assert!(matches!(
        refused,
        Err(RecoveryError::DiskCapExceeded { .. })
    ));
    assert!(!dir.join(MANIFEST).exists());
}

#[test]
fn a_leftover_manifest_temporary_is_ignored_and_collected() {
    let (_root, dir) = store();
    let lock = RecoveryLock::acquire(&dir).unwrap();
    write_generation(&lock, &[entry("a", "a.md", b"kept")]).unwrap();
    fs::write(
        dir.join(format!("{TEMP_PREFIX}{}", "0123".repeat(8))),
        b"{\"version\":1,\"generation\":9,\"entries\":[]}",
    )
    .unwrap();
    assert_eq!(ids(&on_disk(&dir).unwrap()), ["a"]);
    write_generation(&lock, &[entry("a", "a.md", b"next")]).unwrap();
    assert!(!listing(&dir)
        .iter()
        .any(|name| name.starts_with(TEMP_PREFIX)));
}

#[test]
fn a_damaged_manifest_is_reported_and_nothing_is_read() {
    let (_root, dir) = store();
    let lock = RecoveryLock::acquire(&dir).unwrap();
    write_generation(&lock, &[entry("a", "a.md", b"text")]).unwrap();
    let full = fs::read(dir.join(MANIFEST)).unwrap();
    // Truncated.
    fs::write(dir.join(MANIFEST), &full[..full.len() / 2]).unwrap();
    let found = on_disk(&dir).unwrap();
    assert_eq!(found.manifest, ManifestState::Damaged);
    assert!(found.entries.is_empty());
    // Unknown version.
    let mut value: serde_json::Value = serde_json::from_slice(&full).unwrap();
    value["version"] = serde_json::json!(2);
    write_manifest_json(&dir, &value);
    assert_eq!(
        on_disk(&dir).unwrap().manifest,
        ManifestState::UnknownVersion(2)
    );
    // Over the manifest bound: refused without reading it all.
    fs::write(
        dir.join(MANIFEST),
        vec![b' '; MAX_MANIFEST_BYTES as usize + 10],
    )
    .unwrap();
    assert_eq!(on_disk(&dir).unwrap().manifest, ManifestState::Damaged);
    // Gone, with a payload still there: not the same as nothing kept.
    fs::remove_file(dir.join(MANIFEST)).unwrap();
    assert!(matches!(on_disk(&dir), Err(RecoveryError::Io(_))));
    delete_all(&lock).unwrap();
    assert_eq!(on_disk(&dir).unwrap().manifest, ManifestState::Empty);
}

#[test]
fn a_damaged_entry_is_reported_and_the_others_still_enumerate() {
    let (_root, dir) = store();
    let lock = RecoveryLock::acquire(&dir).unwrap();
    let ids_in = [
        "good", "trunc", "length", "digest", "dupa", "outside", "huge",
    ];
    let entries: Vec<EntryInput<'_>> = ids_in
        .iter()
        .map(|id| entry(id, "n.md", b"0123456789"))
        .collect();
    write_generation(&lock, &entries).unwrap();
    let mut value = manifest_json(&dir);
    let file_of = |value: &serde_json::Value, index: usize| {
        value["entries"][index]["file"].as_str().unwrap().to_owned()
    };
    // Truncated payload.
    fs::write(dir.join(file_of(&value, 1)), b"01234").unwrap();
    // Declared length longer than the bytes on disk is truncation; shorter is a mismatch.
    value["entries"][2]["length"] = serde_json::json!(4);
    // Digest of different bytes.
    value["entries"][3]["sha256"] = serde_json::json!(hex(&Sha256::digest(b"something else")));
    // Duplicate id: both copies are damaged.
    value["entries"][4]["id"] = serde_json::json!("good");
    // A payload name that leaves the directory.
    value["entries"][5]["file"] = serde_json::json!("../escape.bin");
    fs::write(dir.parent().unwrap().join("escape.bin"), b"0123456789").unwrap();
    // A length past the generation bound is refused before any allocation.
    value["entries"][6]["length"] = serde_json::json!(u64::MAX);
    write_manifest_json(&dir, &value);

    let found = on_disk(&dir).unwrap();
    assert!(found.entries.is_empty(), "{:?}", ids(&found));
    let damage: Vec<(&str, &Damage)> = found
        .damaged
        .iter()
        .map(|item| (item.id.as_str(), &item.damage))
        .collect();
    assert_eq!(
        damage,
        [
            ("good", &Damage::DuplicateId),
            ("trunc", &Damage::Truncated),
            ("length", &Damage::LengthMismatch),
            ("digest", &Damage::DigestMismatch),
            ("good", &Damage::DuplicateId),
            ("outside", &Damage::BadName),
            ("huge", &Damage::OverBound),
        ]
    );

    // Without the duplicate, the good entry enumerates beside the damaged ones.
    value["entries"][4]["id"] = serde_json::json!("dupa");
    write_manifest_json(&dir, &value);
    let found = on_disk(&dir).unwrap();
    assert_eq!(ids(&found), ["good", "dupa"]);
    assert_eq!(found.damaged.len(), 5);
}

#[test]
fn a_missing_payload_is_reported() {
    let (_root, dir) = store();
    let lock = RecoveryLock::acquire(&dir).unwrap();
    write_generation(&lock, &[entry("a", "a.md", b"a"), entry("b", "b.md", b"b")]).unwrap();
    let file = manifest_json(&dir)["entries"][0]["file"]
        .as_str()
        .unwrap()
        .to_owned();
    fs::remove_file(dir.join(file)).unwrap();
    let found = on_disk(&dir).unwrap();
    assert_eq!(ids(&found), ["b"]);
    assert_eq!(found.damaged[0].damage, Damage::Missing);
}

#[test]
fn a_damaged_payload_still_counts_against_the_read_bound() {
    // A manifest naming one large payload under several ids with wrong digests must not
    // make enumeration read the generation bound once per entry.
    let (_root, dir) = store();
    let lock = RecoveryLock::acquire(&dir).unwrap();
    let big = vec![b'z'; 13_000_000];
    write_generation(
        &lock,
        &[entry("a", "a.md", &big), entry("b", "b.md", b"small")],
    )
    .unwrap();
    let mut value = manifest_json(&dir);
    let mut copy = value["entries"][0].clone();
    copy["id"] = serde_json::json!("c");
    value["entries"][0]["sha256"] = serde_json::json!(hex(&Sha256::digest(b"wrong")));
    value["entries"].as_array_mut().unwrap().push(copy);
    write_manifest_json(&dir, &value);
    let found = on_disk(&dir).unwrap();
    assert_eq!(ids(&found), ["b"]);
    let damage: Vec<(&str, &Damage)> = found
        .damaged
        .iter()
        .map(|item| (item.id.as_str(), &item.damage))
        .collect();
    // "a" reserved 13,000,000 bytes before its digest failed, so "c" no longer fits.
    assert_eq!(
        damage,
        [("a", &Damage::DigestMismatch), ("c", &Damage::OverBound)]
    );
}

#[test]
fn a_newer_builds_manifest_is_never_written_over_or_collected() {
    // A rollback: a newer build left a version-2 manifest and its payloads.
    let (_root, dir) = store();
    let lock = RecoveryLock::acquire(&dir).unwrap();
    write_generation(&lock, &[entry("a", "a.md", b"v2 text")]).unwrap();
    let mut value = manifest_json(&dir);
    value["version"] = serde_json::json!(2);
    write_manifest_json(&dir, &value);
    let before = listing(&dir);
    match write_generation(&lock, &[entry("b", "b.md", b"v1 text")]) {
        Err(RecoveryError::UnknownVersion(2)) => {}
        other => panic!("expected UnknownVersion(2), got {other:?}"),
    }
    assert_eq!(listing(&dir), before, "nothing written, nothing collected");
    assert_eq!(manifest_json(&dir)["version"], 2);
    assert_eq!(
        on_disk(&dir).unwrap().manifest,
        ManifestState::UnknownVersion(2)
    );
}

#[test]
fn a_write_over_a_damaged_manifest_collects_nothing() {
    let (_root, dir) = store();
    let lock = RecoveryLock::acquire(&dir).unwrap();
    write_generation(&lock, &[entry("a", "a.md", b"old")]).unwrap();
    let old = manifest_json(&dir)["entries"][0]["file"]
        .as_str()
        .unwrap()
        .to_owned();
    fs::write(dir.join(MANIFEST), b"{ not json").unwrap();
    let written = write_generation(&lock, &[entry("b", "b.md", b"new")]).unwrap();
    assert_eq!(written.generation, 2);
    // Nothing was known to be unreferenced, so the old payload is still there.
    assert!(dir.join(&old).exists());
    assert_eq!(ids(&on_disk(&dir).unwrap()), ["b"]);
}

#[test]
fn a_failed_directory_sync_before_publish_keeps_the_previous_generation() {
    let (_root, dir) = store();
    let lock = RecoveryLock::acquire(&dir).unwrap();
    write_generation(&lock, &[entry("a", "a.md", b"kept")]).unwrap();
    FAIL_SYNC.with(|fail| fail.set(Some(SyncPoint::BeforePublish)));
    let result = write_generation(&lock, &[entry("a", "a.md", b"lost")]);
    FAIL_SYNC.with(|fail| fail.set(None));
    assert!(matches!(result, Err(RecoveryError::Io(_))), "{result:?}");
    let found = on_disk(&dir).unwrap();
    assert_eq!(found.manifest, ManifestState::Valid { generation: 1 });
    assert_eq!(found.entries[0].source, b"kept");
    assert!(!listing(&dir)
        .iter()
        .any(|name| name.starts_with(TEMP_PREFIX)));
}

#[test]
fn a_failed_directory_sync_after_publish_is_reported_and_collects_nothing() {
    let (_root, dir) = store();
    let lock = RecoveryLock::acquire(&dir).unwrap();
    write_generation(&lock, &[entry("a", "a.md", b"old")]).unwrap();
    let old = manifest_json(&dir)["entries"][0]["file"]
        .as_str()
        .unwrap()
        .to_owned();
    FAIL_SYNC.with(|fail| fail.set(Some(SyncPoint::AfterPublish)));
    let result = write_generation(&lock, &[entry("a", "a.md", b"new")]);
    FAIL_SYNC.with(|fail| fail.set(None));
    assert!(
        matches!(result, Err(RecoveryError::NotDurable { generation: 2 })),
        "{result:?}"
    );
    // The previous generation's payload was not collected.
    assert!(dir.join(&old).exists());
}

#[test]
fn a_failed_directory_sync_after_deletion_is_reported() {
    let (_root, dir) = store();
    let lock = RecoveryLock::acquire(&dir).unwrap();
    write_generation(&lock, &[entry("a", "a.md", b"a")]).unwrap();
    FAIL_SYNC.with(|fail| fail.set(Some(SyncPoint::AfterDelete)));
    let result = delete_all(&lock);
    FAIL_SYNC.with(|fail| fail.set(None));
    assert!(matches!(result, Err(RecoveryError::Io(_))), "{result:?}");
}

#[test]
fn a_generation_over_a_bound_is_refused_and_the_previous_one_kept() {
    let (_root, dir) = store();
    let lock = RecoveryLock::acquire(&dir).unwrap();
    write_generation(&lock, &[entry("a", "a.md", b"kept")]).unwrap();
    let before = listing(&dir);
    let ids33: Vec<String> = (0..=MAX_ENTRIES).map(|n| format!("e{n}")).collect();
    let many: Vec<EntryInput<'_>> = ids33.iter().map(|id| entry(id, "n.md", b"x")).collect();
    assert!(matches!(
        write_generation(&lock, &many),
        Err(RecoveryError::TooManyEntries(33))
    ));
    let big = vec![b'x'; MAX_GENERATION_BYTES as usize + 1];
    assert!(matches!(
        write_generation(&lock, &[entry("big", "big.md", &big)]),
        Err(RecoveryError::TooManyBytes(25_000_001))
    ));
    // The on-disk cap counts files already there, also one this store never collects.
    let leftover = File::create(dir.join("not-ours.bin")).unwrap();
    leftover.set_len(MAX_DISK_BYTES - 10 * 1024 * 1024).unwrap();
    drop(leftover);
    let ten_mb = vec![b'y'; 10 * 1024 * 1024];
    assert!(matches!(
        write_generation(&lock, &[entry("ten", "ten.md", &ten_mb)]),
        Err(RecoveryError::DiskCapExceeded { .. })
    ));
    assert_eq!(
        listing(&dir).len(),
        before.len() + 1,
        "only the planted leftover was added"
    );
    let found = on_disk(&dir).unwrap();
    assert_eq!(ids(&found), ["a"]);
    assert_eq!(found.entries[0].source, b"kept");
}

#[test]
fn invalid_ids_and_names_are_refused() {
    let (_root, dir) = store();
    let lock = RecoveryLock::acquire(&dir).unwrap();
    for id in ["", "../x", "C:\\path", "a b", &"x".repeat(MAX_ID_LEN + 1)] {
        assert!(
            matches!(
                write_generation(&lock, &[entry(id, "n.md", b"")]),
                Err(RecoveryError::InvalidEntry(_))
            ),
            "{id:?}"
        );
    }
    assert!(matches!(
        write_generation(&lock, &[entry("a", "n.md", b""), entry("a", "m.md", b"")]),
        Err(RecoveryError::InvalidEntry(_))
    ));
    let long = "n".repeat(MAX_NAME_BYTES + 1);
    assert!(matches!(
        write_generation(&lock, &[entry("a", &long, b"")]),
        Err(RecoveryError::InvalidEntry(_))
    ));
    assert_eq!(on_disk(&dir).unwrap().manifest, ManifestState::Empty);
}

#[test]
fn a_second_lock_fails_until_the_first_is_dropped() {
    let (_root, dir) = store();
    let first = RecoveryLock::acquire(&dir).unwrap();
    assert!(matches!(
        RecoveryLock::acquire(&dir),
        Err(RecoveryError::LockHeld)
    ));
    drop(first);
    let second = RecoveryLock::acquire(&dir).unwrap();
    write_generation(&second, &[entry("a", "a.md", b"a")]).unwrap();
}

#[test]
fn snapshots_are_never_deleted_on_age() {
    let (_root, dir) = store();
    let lock = RecoveryLock::acquire(&dir).unwrap();
    let old = EntryInput {
        id: "old",
        name: "old.md",
        snapshot_ms: 0,
        source: b"from 1970",
    };
    write_generation(&lock, &[old]).unwrap();
    drop(lock);
    let lock = RecoveryLock::acquire(&dir).unwrap();
    let found = on_disk(&dir).unwrap();
    assert_eq!(found.entries[0].snapshot_ms, 0);
    assert_eq!(found.entries[0].source, b"from 1970");
    // Collecting after a write removes only unreferenced files, never an entry by its age.
    assert!(collect_garbage(&lock).is_empty());
    assert_eq!(ids(&on_disk(&dir).unwrap()), ["old"]);
}

#[test]
fn delete_all_removes_committed_and_temporary_files_and_verifies() {
    let (_root, dir) = store();
    let lock = RecoveryLock::acquire(&dir).unwrap();
    write_generation(&lock, &[entry("a", "a.md", b"a"), entry("b", "b.md", b"b")]).unwrap();
    stage_payloads(&lock, &[entry("c", "c.md", b"c")], &[]).unwrap();
    fs::write(dir.join(format!("{TEMP_PREFIX}9")), b"partial").unwrap();
    delete_all(&lock).unwrap();
    assert!(listing(&dir).is_empty());
    assert_eq!(on_disk(&dir).unwrap().manifest, ManifestState::Empty);
}

#[test]
fn delete_all_refuses_a_folder_it_did_not_write() {
    let (_root, dir) = store();
    let lock = RecoveryLock::acquire(&dir).unwrap();
    write_generation(&lock, &[entry("a", "a.md", b"a")]).unwrap();
    fs::create_dir(dir.join("stray")).unwrap();
    assert!(matches!(
        delete_all(&lock),
        Err(RecoveryError::Unexpected(_))
    ));
    // Refused before anything was removed.
    assert_eq!(ids(&on_disk(&dir).unwrap()), ["a"]);
}

#[cfg(unix)]
mod links {
    use super::*;
    use std::os::unix::fs::symlink;

    #[test]
    fn a_linked_directory_is_refused_for_locking_reading_and_deletion() {
        let root = tempfile::tempdir().unwrap();
        let target = root.path().join("elsewhere");
        fs::create_dir(&target).unwrap();
        fs::write(target.join("precious.txt"), b"keep me").unwrap();
        let dir = root.path().join("recovery");
        symlink(&target, &dir).unwrap();
        assert!(matches!(
            RecoveryLock::acquire(&dir),
            Err(RecoveryError::LinkRefused(_))
        ));
        assert!(matches!(on_disk(&dir), Err(RecoveryError::LinkRefused(_))));
        assert_eq!(fs::read(target.join("precious.txt")).unwrap(), b"keep me");
    }

    #[test]
    fn a_link_inside_the_directory_is_refused_for_reading_and_deletion() {
        let (root, dir) = store();
        let lock = RecoveryLock::acquire(&dir).unwrap();
        write_generation(
            &lock,
            &[entry("a", "a.md", b"0123456789"), entry("b", "b.md", b"b")],
        )
        .unwrap();
        let outside = root.path().join("outside.bin");
        fs::write(&outside, b"0123456789").unwrap();
        // A payload replaced by a link to a file with the right bytes is still refused.
        let file = manifest_json(&dir)["entries"][0]["file"]
            .as_str()
            .unwrap()
            .to_owned();
        fs::remove_file(dir.join(&file)).unwrap();
        symlink(&outside, dir.join(&file)).unwrap();
        let found = on_disk(&dir).unwrap();
        assert_eq!(ids(&found), ["b"]);
        assert_eq!(found.damaged[0].damage, Damage::Link);
        // A linked manifest is refused too.
        let real = dir.join("real-manifest.json");
        fs::rename(dir.join(MANIFEST), &real).unwrap();
        symlink(&real, dir.join(MANIFEST)).unwrap();
        assert_eq!(on_disk(&dir).unwrap().manifest, ManifestState::Damaged);
        // Deletion refuses before removing anything, and never reaches the link's target.
        assert!(matches!(
            delete_all(&lock),
            Err(RecoveryError::LinkRefused(_))
        ));
        assert!(dir.join(&file).symlink_metadata().is_ok());
        assert_eq!(fs::read(&outside).unwrap(), b"0123456789");
    }
}

#[cfg(windows)]
mod links {
    use super::*;
    use std::process::Command;

    fn junction(link: &Path, target: &Path) {
        let status = Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(link)
            .arg(target)
            .status()
            .unwrap();
        assert!(status.success(), "mklink /J failed");
    }

    #[test]
    fn a_junction_directory_is_refused_for_locking_reading_and_deletion() {
        let root = tempfile::tempdir().unwrap();
        let target = root.path().join("elsewhere");
        fs::create_dir(&target).unwrap();
        fs::write(target.join("precious.txt"), b"keep me").unwrap();
        let dir = root.path().join("recovery");
        junction(&dir, &target);
        assert!(matches!(
            RecoveryLock::acquire(&dir),
            Err(RecoveryError::LinkRefused(_))
        ));
        assert!(matches!(on_disk(&dir), Err(RecoveryError::LinkRefused(_))));
        assert_eq!(fs::read(target.join("precious.txt")).unwrap(), b"keep me");
    }

    #[test]
    fn a_junction_inside_the_directory_refuses_deletion() {
        let (root, dir) = store();
        let lock = RecoveryLock::acquire(&dir).unwrap();
        write_generation(&lock, &[entry("a", "a.md", b"a")]).unwrap();
        let target = root.path().join("elsewhere");
        fs::create_dir(&target).unwrap();
        fs::write(target.join("precious.txt"), b"keep me").unwrap();
        junction(&dir.join("inner"), &target);
        assert!(matches!(
            delete_all(&lock),
            Err(RecoveryError::LinkRefused(_))
        ));
        assert_eq!(fs::read(target.join("precious.txt")).unwrap(), b"keep me");
        assert_eq!(ids(&on_disk(&dir).unwrap()), ["a"]);
    }

    #[test]
    fn a_held_old_payload_does_not_turn_a_published_write_into_an_error() {
        use std::os::windows::fs::OpenOptionsExt;
        let (_root, dir) = store();
        let lock = RecoveryLock::acquire(&dir).unwrap();
        write_generation(&lock, &[entry("a", "a.md", b"old")]).unwrap();
        let old = manifest_json(&dir)["entries"][0]["file"]
            .as_str()
            .unwrap()
            .to_owned();
        let held = OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(dir.join(&old))
            .unwrap();
        let written = write_generation(&lock, &[entry("a", "a.md", b"new")]).unwrap();
        assert_eq!(written.generation, 2);
        assert_eq!(written.leftovers, std::slice::from_ref(&old));
        assert_eq!(on_disk(&dir).unwrap().entries[0].source, b"new");
        drop(held);
        // The next write collects it.
        assert!(write_generation(&lock, &[entry("a", "a.md", b"newer")])
            .unwrap()
            .leftovers
            .is_empty());
        assert!(!dir.join(&old).exists());
    }

    #[test]
    fn a_file_symlink_is_refused_for_reading() {
        let (root, dir) = store();
        let lock = RecoveryLock::acquire(&dir).unwrap();
        write_generation(
            &lock,
            &[entry("a", "a.md", b"0123456789"), entry("b", "b.md", b"b")],
        )
        .unwrap();
        let outside = root.path().join("outside.bin");
        fs::write(&outside, b"0123456789").unwrap();
        let file = manifest_json(&dir)["entries"][0]["file"]
            .as_str()
            .unwrap()
            .to_owned();
        fs::remove_file(dir.join(&file)).unwrap();
        // File symlinks need the create-symbolic-link privilege (or Developer Mode).
        if let Err(error) = std::os::windows::fs::symlink_file(&outside, dir.join(&file)) {
            eprintln!("skipped: cannot create a file symlink here ({error})");
            return;
        }
        let found = on_disk(&dir).unwrap();
        assert_eq!(ids(&found), ["b"]);
        assert_eq!(found.damaged[0].damage, Damage::Link);
        let real = dir.join("real-manifest.json");
        fs::rename(dir.join(MANIFEST), &real).unwrap();
        std::os::windows::fs::symlink_file(&real, dir.join(MANIFEST)).unwrap();
        assert_eq!(on_disk(&dir).unwrap().manifest, ManifestState::Damaged);
    }

    /// Open a file as another program would, with that sharing (1 read, 2 write, 4 delete).
    fn hold(path: &Path, share: u32) -> File {
        use std::os::windows::fs::OpenOptionsExt;
        let mut options = OpenOptions::new();
        options.read(true).share_mode(share).open(path).unwrap()
    }

    /// A virus scanner or a backup reads the manifest while a generation is published.
    #[test]
    fn a_manifest_held_for_a_moment_is_still_replaced() {
        for share in [3, 7] {
            let (_root, dir) = store();
            let lock = RecoveryLock::acquire(&dir).unwrap();
            write_generation(&lock, &[entry("a", "a.md", b"old")]).unwrap();
            let held = hold(&dir.join(MANIFEST), share);
            let seen = dir.clone();
            ON_WAIT.set(Some(Box::new(move || {
                // Until the new manifest is in place the old one stands.
                assert_eq!(on_disk(&seen).unwrap().entries[0].source, b"old");
                drop(held);
            })));
            write_generation(&lock, &[entry("a", "a.md", b"new")]).unwrap();
            assert!(ON_WAIT.take().is_none(), "nothing was refused");
            assert_eq!(on_disk(&dir).unwrap().entries[0].source, b"new");
            assert_eq!(listing(&dir).len(), 2, "{:?}", listing(&dir));
        }
    }

    #[test]
    fn a_manifest_that_stays_held_fails_and_keeps_the_previous_generation() {
        let (_root, dir) = store();
        let lock = RecoveryLock::acquire(&dir).unwrap();
        write_generation(&lock, &[entry("a", "a.md", b"old")]).unwrap();
        let held = hold(&dir.join(MANIFEST), 7);
        let started = Instant::now();
        let refused = write_generation(&lock, &[entry("a", "a.md", b"new")]);
        assert!(matches!(refused, Err(RecoveryError::Io(_))), "{refused:?}");
        assert!(started.elapsed().as_millis() >= 100 * u128::from(Patience::LONG));
        assert_eq!(on_disk(&dir).unwrap().entries[0].source, b"old");
        assert!(!listing(&dir)
            .iter()
            .any(|name| name.starts_with(TEMP_PREFIX)));
        drop(held);
        write_generation(&lock, &[entry("a", "a.md", b"new")]).unwrap();
        assert_eq!(on_disk(&dir).unwrap().entries[0].source, b"new");
    }

    /// As long as the reader held it in the runs that reproduced the failure.
    #[test]
    fn a_manifest_held_for_two_seconds_is_still_replaced() {
        let (_root, dir) = store();
        let lock = RecoveryLock::acquire(&dir).unwrap();
        write_generation(&lock, &[entry("a", "a.md", b"old")]).unwrap();
        let started = Instant::now();
        let held = hold(&dir.join(MANIFEST), 7);
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_secs(2));
            drop(held);
        });
        write_generation(&lock, &[entry("a", "a.md", b"new")]).unwrap();
        assert!(started.elapsed().as_secs() >= 2);
        assert_eq!(on_disk(&dir).unwrap().entries[0].source, b"new");
    }

    /// The clean exit has two seconds: a write under way lets go at once, and the final one waits for
    /// half a second in all, however many steps find a file held.
    #[test]
    fn closing_ends_a_wait_and_leaves_half_a_second_for_everything_after_it() {
        let (_root, dir) = store();
        let lock = RecoveryLock::acquire(&dir).unwrap();
        write_generation(&lock, &[entry("a", "a.md", b"old")]).unwrap();
        let held = hold(&dir.join(MANIFEST), 7);
        ON_WAIT.set(Some(Box::new(set_closing)));
        let started = Instant::now();
        // Its first wait is when the app begins to close; without that it would try for three seconds.
        assert!(write_generation(&lock, &[entry("a", "a.md", b"ordinary")]).is_err());
        assert!(started.elapsed().as_millis() < 100 * u128::from(Patience::LONG));
        assert_eq!(
            signals().closing_tries.load(Ordering::Acquire),
            Patience::SHORT
        );
        let waits =
            |mut patience: Patience| std::iter::from_fn(|| patience.wait().then_some(())).count();
        assert_eq!(
            waits(Patience {
                tries: 3,
                ..Patience::short()
            }),
            3
        );
        assert_eq!(waits(Patience::to_write()), 2);
        assert_eq!(waits(Patience::short()), 0);
        drop(held);
        write_generation(&lock, &[entry("a", "a.md", b"last")]).unwrap();
        assert_eq!(on_disk(&dir).unwrap().entries[0].source, b"last");
    }

    /// Turn off asks for the slot this write holds: it must not wait three seconds for it.
    #[test]
    fn turning_off_ends_the_wait_of_a_write() {
        let (_root, dir) = store();
        let lock = RecoveryLock::acquire(&dir).unwrap();
        write_generation(&lock, &[entry("a", "a.md", b"old")]).unwrap();
        let held = hold(&dir.join(MANIFEST), 7);
        let request = std::rc::Rc::new(Cell::new(None));
        let asked = request.clone();
        ON_WAIT.set(Some(Box::new(move || {
            asked.set(Some(TurningOff::begin()));
        })));
        let started = Instant::now();
        assert!(write_generation(&lock, &[entry("a", "a.md", b"new")]).is_err());
        assert!(started.elapsed().as_millis() < 100 * u128::from(Patience::LONG));
        assert!(!Patience::to_write().wait());
        // The deletion itself still waits for a held file, and later writes are patient again.
        assert!(Patience::short().wait());
        drop(request.take());
        assert!(Patience::to_write().wait());
        drop(held);
    }

    #[test]
    fn a_refused_new_file_is_created_again_for_a_while() {
        for prefix in [PAYLOAD_PREFIX, TEMP_PREFIX] {
            let (_root, dir) = store();
            let lock = RecoveryLock::acquire(&dir).unwrap();
            write_generation(&lock, &[entry("a", "a.md", b"old")]).unwrap();
            REFUSE_CREATE.set((prefix, 2));
            write_generation(&lock, &[entry("a", "a.md", b"new")]).unwrap();
            assert_eq!(REFUSE_CREATE.get().1, 0);
            assert_eq!(on_disk(&dir).unwrap().entries[0].source, b"new");
            REFUSE_CREATE.set((prefix, u32::MAX));
            let refused = write_generation(&lock, &[entry("a", "a.md", b"newer")]);
            assert!(matches!(refused, Err(RecoveryError::Io(_))), "{refused:?}");
            assert_eq!(REFUSE_CREATE.get().1, u32::MAX - Patience::LONG - 1);
            assert_eq!(on_disk(&dir).unwrap().entries[0].source, b"new");
            REFUSE_CREATE.set(("", 0));
        }
    }

    /// A scanner has the lock file open without sharing it when the app starts.
    #[test]
    fn a_lock_file_held_for_a_moment_is_still_locked() {
        let (_root, dir) = store();
        drop(RecoveryLock::acquire(&dir).unwrap());
        let held = hold(&dir.join(LOCK), 1);
        ON_WAIT.set(Some(Box::new(move || drop(held))));
        RecoveryLock::acquire(&dir).unwrap();
        assert!(ON_WAIT.take().is_none(), "nothing was refused");
    }

    #[test]
    fn a_failure_names_the_step_and_the_code_only() {
        let error = io::Error::from_raw_os_error(5);
        assert_eq!(
            failure("replacing the list", &error),
            "MDviewer recovery: replacing the list failed, system error 5"
        );
    }

    /// A backup puts an older manifest back during the wait: it is not written over.
    #[test]
    fn an_older_manifest_put_back_during_the_wait_is_not_replaced() {
        let (_root, dir) = store();
        let lock = RecoveryLock::acquire(&dir).unwrap();
        write_generation(&lock, &[entry("a", "a.md", b"first")]).unwrap();
        let older = fs::read(dir.join(MANIFEST)).unwrap();
        write_generation(&lock, &[entry("a", "a.md", b"second")]).unwrap();
        let held = hold(&dir.join(MANIFEST), 7);
        let (path, bytes) = (dir.join(MANIFEST), older.clone());
        ON_WAIT.set(Some(Box::new(move || {
            drop(held);
            fs::write(path, bytes).unwrap();
        })));
        let refused = write_generation(&lock, &[entry("a", "a.md", b"third")]);
        assert!(matches!(refused, Err(RecoveryError::Io(_))), "{refused:?}");
        assert_eq!(fs::read(dir.join(MANIFEST)).unwrap(), older);
    }

    #[test]
    fn a_file_held_for_a_moment_is_still_deleted() {
        let (_root, dir) = store();
        let lock = RecoveryLock::acquire(&dir).unwrap();
        write_generation(&lock, &[entry("a", "a.md", b"a")]).unwrap();
        let held = hold(&dir.join(MANIFEST), 3);
        ON_WAIT.set(Some(Box::new(move || drop(held))));
        delete_all(&lock).unwrap();
        assert!(ON_WAIT.take().is_none(), "nothing was refused");
        assert!(listing(&dir).is_empty());
    }

    #[test]
    fn a_file_held_open_makes_deletion_fail_visibly() {
        use std::os::windows::fs::OpenOptionsExt;
        let (_root, dir) = store();
        let lock = RecoveryLock::acquire(&dir).unwrap();
        write_generation(&lock, &[entry("a", "a.md", b"a")]).unwrap();
        // No delete sharing: Windows refuses to remove the file while this handle is open.
        let held = OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(dir.join(MANIFEST))
            .unwrap();
        match delete_all(&lock) {
            Err(RecoveryError::NotDeleted(names)) => assert_eq!(names, [MANIFEST]),
            other => panic!("expected NotDeleted, got {other:?}"),
        }
        drop(held);
        delete_all(&lock).unwrap();
    }
}

/// Not asserted: write and enumerate time for 1 MB and 25 MB generations, recorded in the PR.
/// Run with `cargo test --release recovery -- --ignored --nocapture`.
#[test]
#[ignore]
fn measure_write_and_enumerate() {
    for (label, size) in [
        ("1 MB", 1_000_000usize),
        ("25 MB", MAX_GENERATION_BYTES as usize),
    ] {
        let (_root, dir) = store();
        let lock = RecoveryLock::acquire(&dir).unwrap();
        let source = vec![b'm'; size];
        let started = Instant::now();
        write_generation(&lock, &[entry("m", "m.md", &source)]).unwrap();
        let wrote = started.elapsed();
        let started = Instant::now();
        let found = on_disk(&dir).unwrap();
        let read = started.elapsed();
        assert_eq!(found.entries[0].source.len(), size);
        println!("recovery {label}: write {wrote:?}, enumerate {read:?}");
    }
}
