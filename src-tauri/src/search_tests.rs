use super::*;
use std::cell::RefCell;
use std::time::{Instant, SystemTime};

struct World {
    dir: tempfile::TempDir,
    db: Connection,
}

static NO_STOP: AtomicBool = AtomicBool::new(false);

impl World {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir(dir.path().join("docs")).unwrap();
        let db = open(&dir.path().join("index.db")).unwrap();
        Self { dir, db }
    }
    fn root(&self) -> PathBuf {
        self.dir.path().join("docs")
    }
    /// Write a file whose time is `at` seconds after 2020.
    fn write(&self, name: &str, text: impl AsRef<[u8]>, at: u64) -> PathBuf {
        // As the OS reports it.
        let path = self
            .root()
            .join(name.replace('/', std::path::MAIN_SEPARATOR_STR));
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(&path, text).unwrap();
        File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(stamp(at))
            .unwrap();
        path
    }
    fn sync(&mut self) -> usize {
        let roots = [self.root()];
        self.sync_roots(&roots)
    }
    fn sync_roots(&mut self, roots: &[PathBuf]) -> usize {
        sync(&mut self.db, roots, &free(&NO_STOP)).unwrap()
    }
    fn find(&self, text: &str) -> Vec<String> {
        names(&find(&self.db, &Query::parse(text), 20, None).unwrap())
    }
    /// Is this lower-case word anywhere in the database file?
    fn file_holds(&self, word: &str) -> bool {
        let bytes = fs::read(self.dir.path().join("index.db")).unwrap();
        bytes
            .to_ascii_lowercase()
            .windows(word.len())
            .any(|part| part == word.as_bytes())
    }
    fn newest(&self, reports: bool) -> Vec<String> {
        names(&newest(&self.db, reports, 100, None, |_| Some(true)).unwrap())
    }
}

fn stamp(at: u64) -> SystemTime {
    UNIX_EPOCH + Duration::from_secs(1_577_836_800 + at)
}

fn free(stop: &AtomicBool) -> Control<'_> {
    Control {
        stop,
        progress: &|_, _| {},
        pause: &|| {},
    }
}

fn names(hits: &[Hit]) -> Vec<String> {
    hits.iter()
        .map(|hit| hit.path.file_name().unwrap().to_string_lossy().into_owned())
        .collect()
}

#[test]
fn finds_by_name_title_and_text_and_ranks_the_named_document_first() {
    let mut world = World::new();
    world.write("engine-choice.md", "# Picking a motor\n\nSome words.", 1);
    world.write("notes.md", "# Notes\n\nThe engine choice was hard.", 2);
    world.write("other.md", "# Other\n\nNothing here.", 3);
    world.sync();
    assert_eq!(
        world.find("engine choice"),
        ["engine-choice.md", "notes.md"]
    );
    assert_eq!(world.find("picking motors"), ["engine-choice.md"]);
    // The last word may still be unfinished; a finished word must match whole.
    assert_eq!(world.find("pick"), ["engine-choice.md"]);
    assert_eq!(world.find("mot"), ["engine-choice.md"]);
    assert!(world.find("mot ").is_empty());
    assert_eq!(world.find("\"choice was\""), ["notes.md"]);
    assert!(world.find("").is_empty());
    assert!(world.find("\" * ( ) - ^ :").is_empty());
}

#[test]
fn lists_newest_first_and_only_reports_when_asked() {
    let mut world = World::new();
    world.write("a-report.md", "# A", 1);
    world.write("plans/b.md", "# B", 3);
    world.write("readme.md", "# C", 2);
    world.sync();
    assert_eq!(world.newest(false), ["b.md", "readme.md", "a-report.md"]);
    assert_eq!(world.newest(true), ["b.md", "a-report.md"]);
}

#[test]
fn reads_only_changed_files_and_follows_edits_renames_and_deletions() {
    let mut world = World::new();
    let a = world.write("a.md", "# Alpha\n\nzebra", 1);
    let b = world.write("b.md", "# Beta\n\ngiraffe", 2);
    assert_eq!(world.sync(), 2);
    assert_eq!(world.sync(), 0, "nothing changed, nothing is read");
    world.write("a.md", "# Alpha\n\nantelope", 3);
    fs::rename(&b, world.root().join("c.md")).unwrap();
    assert_eq!(world.sync(), 3);
    assert!(world.find("zebra").is_empty());
    assert_eq!(world.find("antelope"), ["a.md"]);
    assert_eq!(world.find("giraffe"), ["c.md"]);
    fs::remove_file(a).unwrap();
    world.sync();
    assert!(world.find("antelope").is_empty());
    assert_eq!(count(&world.db).unwrap(), 1);
}

#[test]
fn a_touched_or_copied_file_is_not_a_changed_document() {
    let mut world = World::new();
    world.write("a.md", "# Same\n\ntext", 10);
    world.write("later.md", "# Later", 20);
    world.sync();
    world.write("a.md", "# Same\n\ntext", 30);
    world.write("copy/a.md", "# Same\n\ntext", 40);
    world.sync();
    assert_eq!(world.newest(false), ["later.md", "a.md"]);
    assert_eq!(world.find("same text").len(), 1);
}

/// Renaming or moving a document keeps its text, so only its name tells the difference.
#[test]
fn a_renamed_or_moved_document_is_found_and_filed_by_its_new_name() {
    // The OS reports both names in no particular order: try both, and the full walk.
    for order in 0..3 {
        let mut world = World::new();
        let old = world.write("notes.md", "# Tulips\n\ntext", 5);
        world.sync();
        assert!(world.newest(true).is_empty());
        let new = world.write("plans/audit.md", "# Tulips\n\ntext", 5);
        let roots = [world.root()];
        let mut touched = |path: &PathBuf| {
            let paths = HashSet::from([path.clone()]);
            touch(&mut world.db, &paths, &roots, &free(&NO_STOP)).unwrap();
        };
        match order {
            0 => {
                touched(&new);
                fs::remove_file(&old).unwrap();
                touched(&old);
            }
            1 => {
                fs::remove_file(&old).unwrap();
                touched(&old);
                touched(&new);
            }
            _ => {
                fs::remove_file(&old).unwrap();
                world.sync();
            }
        }
        assert_eq!(world.newest(true), ["audit.md"], "order {order}");
        assert_eq!(world.find("audit "), ["audit.md"]);
        assert_eq!(world.find("plans "), ["audit.md"]);
        assert!(world.find("notes ").is_empty());
        assert_eq!(world.find("text "), ["audit.md"]);
        // And back to a plain name: no longer a report.
        world.write("plain.md", "# Tulips\n\ntext", 5);
        world.sync();
        fs::remove_file(&new).unwrap();
        world.sync();
        assert!(world.newest(true).is_empty());
        assert_eq!(world.find("plain "), ["plain.md"]);
        assert!(world.find("audit ").is_empty());
    }
}

#[test]
fn a_deleted_folder_leaves_the_list_but_an_unplugged_one_does_not() {
    let mut world = World::new();
    let file = world.write("notes/a.md", "# A", 1);
    world.sync();
    let (root, paths) = (world.root(), HashSet::from([file]));
    let away = world.dir.path().join("away");
    fs::rename(&root, &away).unwrap();
    let roots = [root.clone()];
    let touched =
        |world: &mut World| touch(&mut world.db, &paths, &roots, &free(&NO_STOP)).unwrap();
    assert_eq!(touched(&mut world), 0);
    fs::rename(&away, &root).unwrap();
    fs::remove_dir_all(root.join("notes")).unwrap();
    assert_eq!(touched(&mut world), 1);
    assert!(world.newest(false).is_empty());
}

#[test]
fn an_unpinned_folder_leaves_no_words_or_names_in_the_file() {
    let mut world = World::new();
    for n in 0..120 {
        world.write(&format!("keep/{n}.md"), format!("# Keep {n}\n\ncommon"), n);
        world.write(
            &format!("private/zanzibar{n}.md"),
            format!("# Quokka {n}\n\nokapi{n} common"),
            n,
        );
    }
    world.sync();
    for word in ["zanzibar", "quokka", "okapi"] {
        assert!(world.file_holds(word), "{word}");
    }
    world.sync_roots(&[world.root().join("keep")]);
    assert_eq!(count(&world.db).unwrap(), 120);
    for word in ["zanzibar", "quokka", "okapi", "private"] {
        assert!(!world.file_holds(word), "{word} is still in the file");
    }
    assert_eq!(world.find("common ").len(), 20);
}

#[cfg(windows)]
#[test]
fn a_folder_link_is_not_followed() {
    let mut world = World::new();
    world.write("a.md", "# A", 1);
    let outside = world.dir.path().join("outside");
    fs::create_dir(&outside).unwrap();
    fs::write(outside.join("b.md"), "# Outside").unwrap();
    let link = world.root().join("link");
    let made = std::process::Command::new("cmd")
        .args(["/C", "mklink", "/J"])
        .args([&link, &outside])
        .output()
        .unwrap();
    assert!(made.status.success());
    world.sync();
    assert_eq!(world.newest(false), ["a.md"]);
    let paths = HashSet::from([link.join("b.md")]);
    let roots = [world.root()];
    assert_eq!(
        touch(&mut world.db, &paths, &roots, &free(&NO_STOP)).unwrap(),
        0
    );
    assert!(is_document(&world.root().join("a.md"), &roots));
    assert!(!is_document(&link.join("b.md"), &roots));
    assert!(!is_document(&outside.join("b.md"), &roots));
}

/// Closing the app right after unpinning must not leave the words for good.
#[test]
fn an_interrupted_clean_up_is_finished_by_the_next_walk() {
    let mut world = World::new();
    world.write("keep/a.md", "# Keep", 1);
    for n in 0..60 {
        world.write(&format!("private/{n}.md"), format!("# Quokka {n}"), n);
    }
    world.sync();
    let roots = [world.root().join("keep")];
    // Stopped between two steps of the clean-up.
    let stop = AtomicBool::new(false);
    let control = Control {
        pause: &|| stop.store(true, Ordering::Release),
        ..free(&stop)
    };
    sync(&mut world.db, &roots, &control).unwrap();
    assert_eq!(world.newest(false), ["a.md"]);
    let leftover = |db: &Connection| -> bool {
        db.query_row("SELECT leftover FROM state", [], |row| row.get(0))
            .unwrap()
    };
    assert!(leftover(&world.db));
    world.sync_roots(&roots);
    assert!(!leftover(&world.db));
    assert!(!world.file_holds("quokka"));
}

#[test]
fn a_folder_emptied_before_it_is_unpinned_leaves_no_words_either() {
    let mut world = World::new();
    for n in 0..60 {
        world.write(&format!("keep/{n}.md"), format!("# Keep {n}"), n);
        world.write(&format!("private/{n}.md"), format!("# Quokka {n}"), n);
    }
    let roots = [world.root().join("keep"), world.root().join("private")];
    world.sync_roots(&roots);
    for n in 0..60 {
        fs::remove_file(roots[1].join(format!("{n}.md"))).unwrap();
    }
    world.sync_roots(&roots);
    world.sync_roots(&roots[..1]);
    assert!(!world.file_holds("quokka"));
}

/// Renaming `A.md` to `a.md` and then deleting it reports one file under two spellings.
#[test]
fn one_deleted_file_under_two_spellings_is_removed_once() {
    let mut world = World::new();
    let path = world.write("Notes.md", "# A", 1);
    world.write("b.md", "# B", 2);
    world.sync();
    fs::remove_file(&path).unwrap();
    let paths = HashSet::from([path, world.root().join("notes.md")]);
    let roots = [world.root()];
    touch(&mut world.db, &paths, &roots, &free(&NO_STOP)).unwrap();
    assert_eq!(world.newest(false), ["b.md"]);
}

/// A file that equals an older version in one clone is still a document of its own place.
#[test]
fn a_copy_of_an_outdated_version_elsewhere_stays_listed() {
    let mut world = World::new();
    for clone in ["one", "two"] {
        let config = "[remote \"origin\"]\n\turl = https://example.com/me/repo";
        world.write(&format!("{clone}/.git/config"), config, 1);
    }
    world.write("one/skill.md", "# Skill\n\nold tulip", 5);
    world.sync();
    let copy = world.write("other/copy.md", "# Skill\n\nold tulip", 6);
    world.write("two/skill.md", "# Skill\n\nnew tulip", 9);
    world.sync();
    let hits = find(&world.db, &Query::parse("old "), 20, None).unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].path, copy);
    let mut listed = world.newest(false);
    listed.sort();
    assert_eq!(listed, ["copy.md", "skill.md"]);
}

#[test]
fn clones_of_one_repository_show_the_newest_version_once() {
    let mut world = World::new();
    let config =
        |url: &str| format!("[core]\n\tbare = false\n[remote \"origin\"]\n\turl = {url}\n");
    world.write(
        "one/.git/config",
        config("https://example.com/me/repo.git"),
        1,
    );
    world.write("two/.git/config", config("git@example.com:me/repo"), 1);
    world.write(
        "three/.git/config",
        config("https://example.com/me/else"),
        1,
    );
    world.write("one/plan.md", "# Plan\n\nold tulip", 5);
    let new = world.write("two/plan.md", "# Plan\n\nnew tulip", 9);
    world.write("three/plan.md", "# Plan\n\nanother tulip", 7);
    world.sync();
    let hits = find(&world.db, &Query::parse("plan tulip "), 20, None).unwrap();
    assert_eq!(hits.len(), 2);
    assert!(hits.iter().any(|hit| hit.path == new));
    let list = newest(&world.db, false, 9, None, |_| Some(true)).unwrap();
    assert_eq!((list.len(), &list[0].path), (2, &new));
    assert!(
        world.find("old ").is_empty(),
        "only the older version says so"
    );
    assert_eq!(
        origin_key("https://user:secret@example.com/me/repo.git/"),
        "example.com/me/repo"
    );
}

#[test]
fn skips_copies_dependencies_and_archives_but_not_a_folder_pinned_on_purpose() {
    let mut world = World::new();
    world.write("keep.md", "# Keep", 1);
    world.write(".claude/skill.md", "# Dot folders count", 1);
    for dir in [
        "node_modules/x",
        "Target",
        "archive",
        ".claude/worktrees/x",
        "dist",
    ] {
        world.write(&format!("{dir}/no.md"), format!("# No {dir}"), 1);
    }
    world.write("linked/.git", "gitdir: C:/repo/.git/worktrees/linked", 1);
    world.write("linked/no.md", "# Worktree copy", 1);
    world.write("module/.git", "gitdir: ../.git/modules/module", 1);
    world.write("module/sub.md", "# Submodule", 1);
    world.sync();
    let mut listed = world.newest(false);
    listed.sort();
    assert_eq!(listed, ["keep.md", "skill.md", "sub.md"]);
    let roots = [world.root().join("archive"), world.root().join("linked")];
    world.sync_roots(&roots);
    assert_eq!(world.newest(false), ["no.md", "no.md"]);
}

#[test]
fn overlapping_and_unpinned_folders_are_handled_and_missing_ones_keep_their_documents() {
    let mut world = World::new();
    world.write("sub/a.md", "# A", 1);
    world.write("b.md", "# B", 2);
    let (root, sub) = (world.root(), world.root().join("sub"));
    assert_eq!(world.sync_roots(&[root.clone(), sub.clone()]), 2);
    assert_eq!(world.sync_roots(&[root, sub.clone()]), 0);
    assert_eq!(world.sync_roots(std::slice::from_ref(&sub)), 1, "b.md left");
    assert_eq!(world.newest(false), ["a.md"]);
    // An unplugged drive looks like this.
    fs::rename(&sub, world.root().join("elsewhere")).unwrap();
    assert_eq!(world.sync_roots(&[sub]), 0);
    assert_eq!(world.newest(false), ["a.md"]);
}

#[test]
fn applies_single_changes_by_the_same_rules_as_the_walk() {
    let mut world = World::new();
    let a = world.write("a.md", "# A\n\nlemon", 1);
    world.sync();
    let roots = [world.root()];
    world.write("a.md", "# A\n\nmelon", 2);
    let paths = HashSet::from([
        a.clone(),
        world.write("new/b.md", "# B\n\ncherry", 3),
        world.write("node_modules/c.md", "# C\n\ncherry", 3),
        world.write("wt/d.md", "# D\n\ncherry", 3),
        world.write("e.txt", "cherry", 3),
        world.dir.path().join("outside.md"),
    ]);
    world.write("wt/.git", "gitdir: /r/.git/worktrees/wt", 3);
    fs::write(world.dir.path().join("outside.md"), "cherry").unwrap();
    assert_eq!(
        touch(&mut world.db, &paths, &roots, &free(&NO_STOP)).unwrap(),
        2
    );
    assert_eq!(
        touch(&mut world.db, &paths, &roots, &free(&NO_STOP)).unwrap(),
        0
    );
    assert_eq!(world.find("cherry"), ["b.md"]);
    assert_eq!(world.find("melon"), ["a.md"]);
    fs::remove_file(&a).unwrap();
    assert_eq!(
        touch(&mut world.db, &HashSet::from([a]), &roots, &free(&NO_STOP)).unwrap(),
        1
    );
    assert!(world.find("melon").is_empty());
}

#[test]
fn stopping_keeps_what_is_committed_and_removes_nothing() {
    let mut world = World::new();
    for n in 0..BATCH * 2 {
        world.write(&format!("{n}.md"), format!("# Document {n}"), n as u64);
    }
    let stop = AtomicBool::new(false);
    let seen = RefCell::new(Vec::new());
    let control = Control {
        stop: &stop,
        progress: &|done, total| {
            seen.borrow_mut().push((done, total));
            stop.store(done > 0, Ordering::Release);
        },
        pause: &|| {},
    };
    let roots = [world.root()];
    sync(&mut world.db, &roots, &control).unwrap();
    assert_eq!(*seen.borrow(), [(0, BATCH * 2), (BATCH, BATCH * 2)]);
    // The newest files went first.
    assert_eq!(world.newest(false)[0], format!("{}.md", BATCH * 2 - 1));
    assert_eq!(count(&world.db).unwrap(), BATCH);
    sync(&mut world.db, &roots, &free(&stop)).unwrap();
    assert_eq!(
        count(&world.db).unwrap(),
        BATCH,
        "a stopped walk forgets nothing"
    );
    assert_eq!(world.sync(), BATCH);
}

/// A first index shows documents before every folder has been walked (#414), and ends the same.
#[test]
fn a_first_index_shows_something_before_the_walk_ends() {
    let build = || {
        let world = World::new();
        for at in 0..400u64 {
            // Ten in the pinned folder itself, the rest in folders below it.
            let folder = if at < 10 {
                ".".into()
            } else {
                (at / 10).to_string()
            };
            let text = format!("# Document {at}\n\nword{at}");
            world.write(&format!("{folder}/{at}.md"), text, at);
        }
        // A newer copy stands for the document, although the older one is met first.
        world.write("old copy.md", "# Twice\n\ntwice", 500);
        world.write("20/new copy.md", "# Twice\n\ntwice", 501);
        world
    };
    let state = |world: &World| {
        let root = world.root();
        let hits = newest(&world.db, false, 1_000, None, |_| Some(true)).unwrap();
        let hits: Vec<_> = hits
            .into_iter()
            .map(|hit| {
                let path = hit.path.strip_prefix(&root).unwrap().to_path_buf();
                (path, hit.title, hit.changed)
            })
            .collect();
        (hits, world.find("twice"), world.find("word7"))
    };
    let mut whole = build();
    assert_eq!(whole.sync(), 402);
    assert_eq!(whole.find("twice"), ["new copy.md"]);
    let nothing = HashMap::new;
    for (look, early) in [(Duration::ZERO, true), (Duration::from_secs(600), false)] {
        let mut world = build();
        let seen = RefCell::new(Vec::new());
        let control = Control {
            stop: &NO_STOP,
            progress: &|done, total| seen.borrow_mut().push((done, total)),
            pause: &|| {},
        };
        let root = world.root();
        // A pinned folder inside a pinned folder is read once.
        let roots = [root.clone(), root.join("20")];
        let changed = sync_within(&mut world.db, &roots, &control, &nothing, look).unwrap();
        assert_eq!(changed, 402);
        let seen = seen.borrow().clone();
        // No time at all: only the pinned folders' own files were met, 11 in each.
        assert_eq!(seen.contains(&(22, 0)), early, "{seen:?}");
        assert!(seen.contains(&(0, 402)) && seen.ends_with(&[(402, 402)]));
        assert_eq!(state(&world), state(&whole));
        assert!(is_tidy(&world.db).unwrap());
        // Later walks look at nothing twice.
        let again = sync_within(&mut world.db, &roots, &control, &nothing, look);
        assert_eq!(again.unwrap(), 0);
    }
}

/// The app is closed after the first documents were shown and before the walk ended.
#[test]
fn a_first_index_cut_short_ends_the_same_later() {
    let mut world = World::new();
    // The list was turned on before the folder held anything.
    assert_eq!(world.sync(), 0);
    world.write("a.md", "# Same\n\nokapi", 1);
    world.write("gone.md", "# Gone\n\nzanzibar", 2);
    world.write("sub/b.md", "# Same\n\nokapi", 3);
    let (roots, nothing) = ([world.root()], HashMap::new);
    let stop = AtomicBool::new(false);
    let control = Control {
        stop: &stop,
        progress: &|done, _| stop.store(done > 0, Ordering::Release),
        pause: &|| {},
    };
    let look = Duration::ZERO;
    sync_within(&mut world.db, &roots, &control, &nothing, look).unwrap();
    assert_eq!(world.find("okapi"), ["a.md"], "shown before the walk");
    assert_eq!(world.find("zanzibar"), ["gone.md"]);
    // Stopped from the start: nothing is read and nothing forgotten.
    sync_within(&mut world.db, &roots, &free(&stop), &nothing, look).unwrap();
    assert_eq!(world.find("okapi"), ["a.md"]);
    fs::remove_file(world.root().join("gone.md")).unwrap();
    assert_eq!(world.sync(), 2);
    assert_eq!(world.find("okapi"), ["b.md"], "the newer copy stands");
    assert!(world.find("zanzibar").is_empty());
    assert!(!world.file_holds("zanzibar") && !world.file_holds("gone.md"));
    assert_eq!(world.sync(), 0);
}

#[test]
fn reads_odd_files_and_stores_no_document_text() {
    let mut world = World::new();
    let wide: Vec<u8> = [0xff, 0xfe]
        .into_iter()
        .chain(
            "# Wide\n\npelican"
                .encode_utf16()
                .flat_map(u16::to_le_bytes),
        )
        .collect();
    world.write("wide.md", wide, 1);
    world.write("bad.md", b"# Bad \xff\xfe bytes\n\nostrich", 2);
    world.write("empty.md", "", 3);
    world.write(
        "fence.md",
        "```\n# not a heading\n```\n# Real title ##\n",
        4,
    );
    world.write(
        "image.md",
        "# I\n\n![x](data:image/png;base64,QUJD+marmot)",
        5,
    );
    world.sync();
    assert_eq!(world.find("pelican"), ["wide.md"]);
    assert_eq!(world.find("ostrich"), ["bad.md"]);
    assert!(world.find("marmot").is_empty());
    let hits = newest(&world.db, false, 9, None, |_| Some(true)).unwrap();
    assert!(hits.iter().any(|hit| hit.title == "Real title"));
    world.write("secret.md", "# S\n\nUNUSUALWORD followed-by other", 6);
    world.sync();
    drop(world.db);
    let bytes = fs::read(world.dir.path().join("index.db")).unwrap();
    let stored = String::from_utf8_lossy(&bytes).into_owned();
    assert!(
        !stored.contains("UNUSUALWORD"),
        "words are folded, never the text"
    );
    assert!(!stored.contains("followed-by other"));
}

#[test]
fn word_forms_share_a_stem_and_different_words_do_not() {
    for forms in [
        &["plan", "plans", "planned", "planning"][..],
        &["cache", "caches", "cached", "caching"],
        &["index", "indexes", "indexed"],
        &["call", "calls", "called"],
        &["note", "notes"],
    ] {
        for form in forms {
            assert_eq!(stem(form), stem(forms[0]), "{form}");
        }
    }
    assert_ne!(stem("notes"), stem("not"));
    assert_eq!(stem("été"), "été");
}

#[test]
fn snippets_mark_the_matched_words_of_the_best_line() {
    let world = World::new();
    let path = world.write(
        "a.md",
        "# Plans for speed\n\nOne plan.\n\n- The planned index makes search fast, été included.\n",
        1,
    );
    let show = |text: &str| {
        snippet(&path, &Query::parse(text)).map(|pieces| {
            pieces
                .iter()
                .map(|(text, hit)| {
                    if *hit {
                        format!("[{text}]")
                    } else {
                        text.clone()
                    }
                })
                .collect::<String>()
        })
    };
    let expected = "The [planned] index makes [search] fast, été included.";
    assert_eq!(show("plans search ").as_deref(), Some(expected));
    assert_eq!(show("ÉTÉ ").unwrap().matches('[').count(), 1);
    assert_eq!(show("missing"), None);
    let long = world.write(
        "long.md",
        format!("{}needle {}", "é ".repeat(300), "x".repeat(900)),
        1,
    );
    let text: String = snippet(&long, &Query::parse("needle "))
        .unwrap()
        .into_iter()
        .map(|(text, _)| text)
        .collect();
    assert!(text.starts_with("… ") && text.contains("needle") && text.chars().count() < 260);
}

/// The same texts as `tests/document-titles.test.ts`, which asks the reader's own parser.
#[test]
fn titles_are_what_the_reader_shows() {
    let cases: Vec<HashMap<String, String>> =
        serde_json::from_str(include_str!("../../tests/fixtures/document-titles.json")).unwrap();
    let mut world = World::new();
    for (n, case) in cases.iter().enumerate() {
        world.write(&format!("{n}.md"), &case["text"], 1_000 - n as u64);
    }
    world.sync();
    let hits = newest(&world.db, false, 100, None, |_| Some(true)).unwrap();
    assert_eq!(hits.len(), cases.len());
    for (hit, case) in hits.iter().zip(&cases) {
        assert_eq!(hit.title, case["title"], "{}", case["why"]);
    }
}

#[test]
fn headings_after_front_matter_and_inline_code_count_as_headings() {
    let mut world = World::new();
    // Between equal documents, a word in a heading ranks above the same word in the text.
    world.write("text.md", "---\ntitle: One\n---\nzebra\n\nMore words\n", 2);
    world.write(
        "heading.md",
        "---\ntitle: Two\n---\n```x```\n\nzebra\n---\n\nMore\n",
        1,
    );
    world.sync();
    assert_eq!(world.find("zebra "), ["heading.md", "text.md"]);
}

/// Marked words of the line shown under a result.
fn marked(path: &Path, text: &str) -> Option<(String, Vec<String>)> {
    let pieces = snippet(path, &Query::parse(text))?;
    let line = pieces.iter().map(|(text, _)| text.as_str()).collect();
    let hits = pieces.into_iter().filter(|(_, hit)| *hit);
    Some((line, hits.map(|(text, _)| text).collect()))
}

#[test]
fn a_word_typed_without_its_accents_is_found_and_shown() {
    let mut world = World::new();
    let path = world.write(
        "a.md",
        "# Places\n\nThe Café Müller, a re\u{301}sume\u{301} and smørrebrød.\n",
        1,
    );
    world.sync();
    for (typed, word) in [
        ("cafe ", "Café"),
        ("CAFÉ", "Café"),
        ("cafe\u{301} ", "Café"),
        ("mull", "Müller"),
        ("resume ", "re\u{301}sume\u{301}"),
        ("résumé ", "re\u{301}sume\u{301}"),
        ("smørrebrød ", "smørrebrød"),
    ] {
        assert_eq!(world.find(typed), ["a.md"], "{typed}");
        let (line, words) = marked(&path, typed).unwrap_or_else(|| panic!("{typed}: no line"));
        assert!(line.starts_with("The Café"), "{line}");
        assert_eq!(words, [word], "{typed}");
    }
    // To the index "ø" is a letter of its own.
    assert!(world.find("smorrebrod ").is_empty());
    assert_eq!(marked(&path, "smorrebrod "), None);
}

#[test]
fn a_snippet_does_not_repeat_the_title() {
    let world = World::new();
    let path = world.write(
        "a.md",
        "---\ntitle: Zebra care\n---\n\n# Zebra care\n\nFeed the zebra.\n",
        1,
    );
    assert_eq!(marked(&path, "zebra care ").unwrap().0, "Feed the zebra.");
    let path = world.write("b.md", "Zebra\ncare\n====\n\nFeed the zebra.\n", 1);
    assert_eq!(marked(&path, "zebra care ").unwrap().0, "Feed the zebra.");
}

/// The reader shows such front matter as text, so these are not among the texts both sides share.
#[test]
fn a_title_over_several_lines_is_listed_whole() {
    let world = World::new();
    for (value, title) in [
        ("A long\n  title # note\n  more\nx: 1", "A long title"),
        ("\"A \\\"long\\\"\n\n  title\" # note", "A \"long\" title"),
        ("'It''s\n  long'", "It's long"),
        ("One\nx: 1", "One"),
    ] {
        let text = format!("---\ntitle: {value}\n---\n\nFeed the zebra a title.\n");
        let path = world.write("a.md", text, 1);
        assert_eq!(read(&path).unwrap().title, title);
        let shown = marked(&path, "long title ").unwrap().0;
        assert_eq!(shown, "Feed the zebra a title.");
    }
}

/// Every line was compared with every heading that has the title's text.
#[test]
fn a_snippet_of_many_equal_headings_comes_soon() {
    let world = World::new();
    let path = world.write("a.md", "# a\n".repeat(200_000) + "\nzebra\n", 1);
    let start = Instant::now();
    assert_eq!(marked(&path, "zebra ").unwrap().0, "zebra");
    let took = start.elapsed();
    assert!(took < Duration::from_secs(5), "{took:?}");
}

#[test]
fn a_damaged_or_older_index_is_rebuilt_and_removal_leaves_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("index.db");
    fs::write(
        &file,
        b"this is not a database, not even close to one".repeat(50),
    )
    .unwrap();
    let db = open(&file).unwrap();
    assert!(baseline(&db).unwrap() > 0);
    set_baseline(&db, 42).unwrap();
    drop(db);
    let db = open(&file).unwrap();
    assert_eq!(baseline(&db).unwrap(), 42, "a good index is kept");
    db.pragma_update(None, "user_version", SCHEMA + 1).unwrap();
    drop(db);
    let db = open(&file).unwrap();
    assert_ne!(baseline(&db).unwrap(), 42);
    drop(db);
    remove(&file).unwrap();
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 0);
    remove(&file).unwrap();
}

#[test]
fn query_terms_drop_common_words_unless_nothing_else_is_left() {
    let terms = |text: &str| Query::parse(text).terms;
    assert_eq!(
        terms("what did we decide about the index"),
        ["decide", "index"]
    );
    assert_eq!(terms("how to"), ["how", "to"]);
    assert_eq!(terms("find \"to be\" here"), ["find", "to be", "here"]);
    assert!(Query::parse("index").open_ended);
    assert!(!Query::parse("index ").open_ended);
    assert!(!Query::parse("index the").open_ended);
}

/// The speed budget (docs/design/DOCUMENT_INDEX.md), generous enough for a busy CI runner: 4,000
/// documents are indexed in under 60 s, a search answers within 250 ms, an unchanged folder is
/// checked in under 5 s and one edit lands in under 1 s.
#[test]
fn stays_within_the_speed_budget() {
    const FILES: usize = 4_000;
    let mut world = World::new();
    let words: Vec<String> = (0..3_000)
        .map(|n| format!("w{}", n * 7_919 % 3_001))
        .collect();
    for n in 0..FILES {
        let body: Vec<&str> = (0..400)
            .map(|k| words[(n * 31 + k * k) % words.len()].as_str())
            .collect();
        let path = world.root().join(format!("d{}/{n}.md", n % 40));
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, format!("# Document {n}\n\n{}", body.join(" "))).unwrap();
    }
    let timed = |limit: u64, what: &str, act: &mut dyn FnMut()| {
        let start = Instant::now();
        act();
        let took = start.elapsed();
        eprintln!("{what}: {took:?}");
        assert!(took < Duration::from_millis(limit), "{what} took {took:?}");
    };
    timed(60_000, "first index", &mut || {
        assert_eq!(world.sync(), FILES)
    });
    timed(5_000, "unchanged check", &mut || {
        assert_eq!(world.sync(), 0)
    });
    timed(250, "search", &mut || {
        assert!(!world.find("w12 w800 w2500 document").is_empty());
    });
    let edited = world.write("d1/1.md", "# Edited\n\nokapi", 5);
    let roots = [world.root()];
    timed(1_000, "one edit", &mut || {
        touch(
            &mut world.db,
            &HashSet::from([edited.clone()]),
            &roots,
            &free(&NO_STOP),
        )
        .unwrap();
    });
    assert_eq!(world.find("okapi"), ["1.md"]);
    // Off the budget (it waits until the indexer is idle), but it rewrites the word index.
    timed(15_000, "tidy after the edit", &mut || {
        assert!(tidy(&mut world.db, &free(&NO_STOP)).unwrap());
    });
}

/// The best are ranked over the whole index first (#414): with every folder pinned, and with one
/// left out, a search still gives what ranking only the pinned files gives.
#[test]
fn a_folder_left_out_takes_no_place_among_the_best() {
    let mut world = World::new();
    for n in 0..40 {
        // The folder left out holds the better matches, more of them than a search looks at.
        world.write(&format!("left/{n}.md"), format!("# Okapi {n}"), n);
        world.write(&format!("kept/{n}.md"), format!("# Note {n}\n\nokapi"), n);
    }
    world.sync();
    let search = |pins: Option<&[PathBuf]>| {
        find(&world.db, &Query::parse("okapi "), 10, pins)
            .unwrap()
            .into_iter()
            .map(|hit| hit.path)
            .collect::<Vec<_>>()
    };
    let everywhere = search(None);
    assert_eq!(everywhere.len(), 10);
    assert!(everywhere
        .iter()
        .all(|path| path.starts_with(world.root().join("left"))));
    assert_eq!(search(Some(&[world.root()])), everywhere);
    let kept = [world.root().join("kept")];
    let hits = search(Some(&kept));
    assert_eq!(hits.len(), 10);
    assert!(hits.iter().all(|path| path.starts_with(&kept[0])));
}

/// Issue #414: the words of an edited or deleted document must not stay in `index.db` until some
/// later merge. A walk tidies them at once; changes the OS reported are tidied when idle.
#[test]
fn edited_and_deleted_documents_leave_no_words_in_the_file() {
    let mut world = World::new();
    // File names, titles and these words start with different letters: the index stores a word
    // after the one before it as what differs, so a shared start would hide it from this check.
    world.write("one.md", "# Alpha\n\nkookaburra", 1);
    let two = world.write("two.md", "# Beta\n\nbandicoot", 2);
    world.write("three.md", "# Gamma\n\ncommon", 3);
    world.sync();
    assert!(world.file_holds("kookaburra") && world.file_holds("bandicoot"));
    world.write("one.md", "# Alpha\n\nantelope", 4);
    fs::remove_file(&two).unwrap();
    world.sync();
    assert_eq!(world.find("antelope"), ["one.md"]);
    for word in ["kookaburra", "bandicoot"] {
        assert!(!world.file_holds(word), "{word} is still in the file");
    }
    // Reported by the OS one at a time: nothing is merged per change, everything once idle.
    let four = world.write("four.md", "# Delta\n\nwombat", 5);
    world.sync();
    assert!(world.file_holds("wombat"));
    fs::remove_file(&four).unwrap();
    let (paths, roots) = (HashSet::from([four]), [world.root()]);
    assert_eq!(
        touch(&mut world.db, &paths, &roots, &free(&NO_STOP)).unwrap(),
        1
    );
    assert!(
        tidy(&mut world.db, &free(&NO_STOP)).unwrap(),
        "there was something to tidy"
    );
    assert!(!world.file_holds("wombat"), "wombat is still in the file");
    assert!(
        !tidy(&mut world.db, &free(&NO_STOP)).unwrap(),
        "nothing left to tidy"
    );
    assert_eq!(world.find("common antelope").len(), 2);
}

/// Runs git with a fixed identity and time, and no settings of the machine it runs on.
/// An empty file, so the settings of the machine the tests run on do not count.
fn empty_config() -> PathBuf {
    let path = std::env::temp_dir().join("mdviewer-search-tests.gitconfig");
    fs::write(&path, "").unwrap();
    path
}

/// `date` is the time of commits; without it, git uses the clock, as a checkout does.
fn git(dir: &Path, date: Option<&str>, args: &[&str]) -> String {
    let mut command = std::process::Command::new("git");
    if let Some(date) = date {
        command
            .env("GIT_AUTHOR_DATE", date)
            .env("GIT_COMMITTER_DATE", date);
    }
    let out = command
        .current_dir(dir)
        .args(["-c", "user.name=T", "-c", "user.email=t@example.com"])
        .args(["-c", "commit.gpgsign=false", "-c", "core.autocrlf=false"])
        .args(["-c", "init.defaultBranch=main", "-c", "gc.auto=0"])
        .args(args)
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", empty_config())
        .output()
        .expect("git runs (the clone tests need it)");
    assert!(
        out.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

fn set_time(path: &Path, at: SystemTime) {
    File::options()
        .write(true)
        .open(path)
        .unwrap()
        .set_modified(at)
        .unwrap();
}

/// Issue #414: git gives every file it checks out the time of the checkout, so a clone made
/// today of an older commit must not stand for the document over a clone that holds a newer text.
#[test]
fn a_fresh_clone_of_older_text_does_not_hide_the_newest_version() {
    let mut world = World::new();
    let origin = world.dir.path().join("origin");
    fs::create_dir(&origin).unwrap();
    git(&origin, Some("2020-06-01T00:00:00Z"), &["init", "-q"]);
    fs::write(origin.join("plan.md"), "# Plan\n\nold tulip").unwrap();
    git(&origin, Some("2020-06-01T00:00:00Z"), &["add", "plan.md"]);
    git(
        &origin,
        Some("2020-06-01T00:00:00Z"),
        &["commit", "-qm", "one"],
    );
    let older = git(
        &origin,
        Some("2020-06-01T00:00:00Z"),
        &["rev-parse", "HEAD"],
    );
    fs::write(origin.join("plan.md"), "# Plan\n\nnew tulip").unwrap();
    git(
        &origin,
        Some("2021-06-01T00:00:00Z"),
        &["commit", "-qam", "two"],
    );
    let june_2021: i64 = 1_622_505_600_000;
    // A commit stored as a file of its own, and one in a pack, as a fresh clone has it.
    assert_eq!(head(&origin).map(|head| head.commit), Some(june_2021));
    git(&origin, None, &["repack", "-adq"]);
    git(&origin, None, &["pack-refs", "--all"]);
    assert!(!origin.join(".git/refs/heads/main").exists());
    // Git's index, in its plain and its compressed form (version 4).
    let staging = world.dir.path().join("staging");
    fs::create_dir_all(staging.join("docs/notes")).unwrap();
    git(&staging, None, &["init", "-q"]);
    let files = [
        ("docs/notes/a.md", "a"),
        ("docs/notes/ab.md", "ab"),
        ("readme.md", "abc"),
        ("x.txt", "x"),
    ];
    for (name, text) in files {
        fs::write(staging.join(name), text).unwrap();
    }
    git(&staging, None, &["add", "."]);
    for version in ["2", "4"] {
        git(
            &staging,
            None,
            &["update-index", "--index-version", version],
        );
        let index = fs::read(staging.join(".git/index")).unwrap();
        let mut sizes: Vec<_> = read_index(&index, 20)
            .unwrap()
            .into_iter()
            .map(|(name, entry)| (name, entry.2))
            .collect();
        sizes.sort();
        let want = [
            ("docs/notes/a.md", 1),
            ("docs/notes/ab.md", 2),
            ("readme.md", 3),
        ];
        assert_eq!(
            sizes,
            want.map(|(name, size)| (name.to_string(), size)),
            "version {version}"
        );
    }
    assert_eq!(head(&origin).map(|head| head.commit), Some(june_2021));
    let origin_text = origin.to_string_lossy().into_owned();
    git(&world.root(), None, &["clone", "-q", &origin_text, "one"]);
    // Cloned long ago: its checkout and its file are as old as the newer commit.
    set_time(&world.root().join("one/plan.md"), stamp(60_000_000));
    git(&world.root(), None, &["clone", "-q", &origin_text, "two"]);
    let two = world.root().join("two");
    git(&two, None, &["checkout", "-q", &older]);
    world.sync();
    let shown = newest(&world.db, false, 9, None, |_| Some(true)).unwrap();
    assert_eq!(shown.len(), 1);
    assert!(
        shown[0].path.starts_with(world.root().join("one")),
        "{shown:?}"
    );
    assert_eq!(world.find("tulip"), ["plan.md"]);
    assert!(
        world.find("old ").is_empty(),
        "the clone of the older commit is hidden"
    );
    // An edit made right after the checkout, at a time git could have written the file, is newer
    // than any commit: git's index shows that git did not write it.
    let edited = two.join("plan.md");
    fs::write(&edited, "# Plan\n\nnewest tulip").unwrap();
    // Dated before the checkout was recorded, so only git's index can tell.
    set_time(&edited, SystemTime::now() - Duration::from_secs(120));
    world.sync();
    let shown = newest(&world.db, false, 9, None, |_| Some(true)).unwrap();
    assert_eq!((shown.len(), &shown[0].path), (1, &edited));
}

/// A removed word is gone only once the log is written into the file: a search holding a
/// snapshot of the log keeps the index untidy until it ends, and the next tidy finishes.
#[test]
fn a_search_holding_a_snapshot_keeps_the_index_untidy_until_it_ends() {
    let mut world = World::new();
    world.db.busy_timeout(Duration::from_millis(100)).unwrap();
    world.write("one.md", "# Alpha\n\nkookaburra", 1);
    world.write("two.md", "# Beta\n\ncommon", 2);
    world.sync();
    let reader = open_reader(&world.dir.path().join("index.db")).unwrap();
    reader.execute_batch("BEGIN").unwrap();
    let listed: i64 = reader
        .query_row("SELECT count(*) FROM docs", [], |row| row.get(0))
        .unwrap();
    assert_eq!(listed, 2);
    world.write("one.md", "# Alpha\n\nantelope", 3);
    world.sync();
    assert!(
        !is_tidy(&world.db).unwrap(),
        "the log still holds the removed word"
    );
    reader.execute_batch("COMMIT").unwrap();
    assert!(tidy(&mut world.db, &free(&NO_STOP)).unwrap());
    assert!(is_tidy(&world.db).unwrap());
    assert!(
        !world.file_holds("kookaburra"),
        "kookaburra is still in the file"
    );
    let log = world.dir.path().join("index.db-wal");
    assert_eq!(fs::metadata(log).map_or(0, |log| log.len()), 0);
}

/// An index of compressed paths (version 4) can name one long path again and again; it is not
/// kept beyond a bound, and file times decide instead.
#[test]
fn a_git_index_that_expands_too_far_is_not_used() {
    let index = |names: &[(u8, &str)]| {
        let mut bytes = b"DIRC".to_vec();
        bytes.extend(4u32.to_be_bytes());
        bytes.extend((names.len() as u32).to_be_bytes());
        for (drop, rest) in names {
            bytes.extend([0; 40 + 20]);
            bytes.extend(0xfffu16.to_be_bytes());
            bytes.push(*drop);
            bytes.extend(rest.as_bytes());
            bytes.push(0);
        }
        bytes
    };
    let long = format!("{}a.md", "x".repeat(4_000));
    let small = read_index(&index(&[(0, &long), (4, "b.md")]), 20).unwrap();
    assert_eq!(small.len(), 2);
    let many: Vec<(u8, &str)> = std::iter::once((0, long.as_str()))
        .chain(std::iter::repeat_n((4, "b.md"), 5_000))
        .collect();
    assert!(read_index(&index(&many), 20).is_none(), "16 MB of paths");
    let longer = format!("{}a.md", "x".repeat(4_100));
    assert!(
        read_index(&index(&[(0, &longer)]), 20).is_none(),
        "one path past 4 KB"
    );
}

/// Make `link` a folder link (a junction on Windows) to `target`.
fn link_folder(link: &Path, target: &Path) {
    #[cfg(windows)]
    {
        let made = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .args([link, target])
            .output()
            .unwrap();
        let error = String::from_utf8_lossy(&made.stderr);
        assert!(made.status.success(), "mklink {link:?}: {error}");
    }
    #[cfg(not(windows))]
    std::os::unix::fs::symlink(target, link).unwrap();
}

/// A checkout's git folders are read only where they are: a link or junction inside `.git` could
/// lead out of the pinned folder.
#[test]
fn git_files_behind_a_link_are_not_read() {
    let world = World::new();
    let repo = world.root().join("repo");
    fs::create_dir(&repo).unwrap();
    git(&repo, Some("2021-06-01T00:00:00Z"), &["init", "-q"]);
    fs::write(repo.join("a.md"), "# A").unwrap();
    git(&repo, Some("2021-06-01T00:00:00Z"), &["add", "a.md"]);
    git(
        &repo,
        Some("2021-06-01T00:00:00Z"),
        &["commit", "-qm", "one"],
    );
    assert!(head(&repo).is_some());
    let away = world.dir.path().join("away");
    // `mklink` takes no `/` in a path.
    let objects = repo.join(".git").join("objects");
    fs::rename(&objects, &away).unwrap();
    link_folder(&objects, &away);
    assert_eq!(
        head(&repo),
        None,
        "the commit is read only inside the checkout"
    );
}

/// A time far in the future in git's log must not overflow.
#[test]
fn a_checkout_time_at_the_end_of_time_does_not_overflow() {
    let head = Head {
        commit: 1_000,
        moved: i64::MAX - 5,
        hash: 20,
    };
    let repo = Arc::new(Repo {
        root: PathBuf::from("nowhere"),
        origin: "example.com/me/repo".into(),
        head: Some(head),
    });
    let file = Found {
        path: PathBuf::from("nowhere").join("a.md"),
        size: 1,
        modified: 5_000,
        repo: Some(repo),
        version: 5_000,
    };
    // No index to compare with: the file's own time.
    let cache = ParsedCache::default();
    assert_eq!(version(&file, &cache, STAGED_BUDGET), 5_000);
}

/// Parsed indexes are kept within a budget, the least recently used dropped first.
#[test]
fn parsed_git_indexes_stay_within_their_budget() {
    let world = World::new();
    let cache = ParsedCache::default();
    let mut roots = Vec::new();
    for name in ["one", "two", "three"] {
        let repo = world.root().join(name);
        fs::create_dir(&repo).unwrap();
        git(&repo, None, &["init", "-q"]);
        fs::write(repo.join("readme.md"), "# R").unwrap();
        git(&repo, None, &["add", "readme.md"]);
        roots.push(repo);
    }
    // Room for two.
    let budget = 2 * MIN_COST;
    for root in &roots {
        let staged = staged_in(&cache, budget, root, 20).unwrap();
        assert!(staged.contains_key("readme.md"));
    }
    let kept = |cache: &ParsedCache| {
        let state = cache.state.lock().unwrap();
        let mut kept: Vec<PathBuf> = state.parsed.keys().cloned().collect();
        kept.sort();
        kept
    };
    let mut want = vec![roots[1].clone(), roots[2].clone()];
    want.sort();
    assert_eq!(kept(&cache), want, "the first was dropped");
    // Using the second makes the third the oldest.
    staged_in(&cache, budget, &roots[1], 20).unwrap();
    staged_in(&cache, budget, &roots[0], 20).unwrap();
    let mut want = vec![roots[0].clone(), roots[1].clone()];
    want.sort();
    assert_eq!(kept(&cache), want);
}

fn reads(cache: &ParsedCache) -> usize {
    cache.state.lock().unwrap().reads
}

/// A damaged index is read once while it stays the same, not again for every file; an entry
/// larger than the whole budget is not kept.
#[test]
fn a_damaged_or_oversized_git_index_is_read_once() {
    let world = World::new();
    let repo = world.root().join("repo");
    fs::create_dir(&repo).unwrap();
    git(&repo, None, &["init", "-q"]);
    fs::write(repo.join("readme.md"), "# R").unwrap();
    git(&repo, None, &["add", "readme.md"]);
    let cache = ParsedCache::default();
    assert!(staged_in(&cache, STAGED_BUDGET, &repo, 20).is_some());
    fs::write(repo.join(".git").join("index"), b"DIRC not an index").unwrap();
    for _ in 0..5 {
        assert!(staged_in(&cache, STAGED_BUDGET, &repo, 20).is_none());
    }
    assert_eq!(
        reads(&cache),
        2,
        "read once before and once after the damage"
    );
    // A budget smaller than one entry keeps nothing.
    let small = ParsedCache::default();
    for _ in 0..2 {
        assert!(staged_in(&small, MIN_COST - 1, &repo, 20).is_none());
    }
    assert!(small.state.lock().unwrap().parsed.is_empty());
}

/// Files of several checkouts whose times interleave read each index once, with room for one.
#[test]
fn interleaved_files_of_several_checkouts_read_each_index_once() {
    let world = World::new();
    let mut files = Vec::new();
    for name in ["one", "two", "three"] {
        let repo = world.root().join(name);
        fs::create_dir(&repo).unwrap();
        git(&repo, None, &["init", "-q"]);
        for k in 0..3 {
            fs::write(repo.join(format!("{k}.md")), format!("# {k}")).unwrap();
        }
        git(&repo, None, &["add", "."]);
        git(&repo, None, &["commit", "-qm", "one"]);
        let url = format!("https://example.com/me/{name}");
        git(&repo, None, &["remote", "add", "origin", &url]);
        let Git::Repo(Some(checkout)) = super::git(&repo, true) else {
            panic!("{name} is a checkout with an origin");
        };
        assert!(checkout.head.is_some(), "{name} has a commit");
        let found = |k: usize| {
            let path = repo.join(format!("{k}.md"));
            let metadata = fs::metadata(&path).unwrap();
            super::found(path, &metadata, Some(checkout.clone()))
        };
        files.extend((0..3).map(found));
    }
    // Newest first across checkouts, as a walk reads them.
    files.sort_by_key(|file| (file.path.file_name().unwrap().to_owned(), file.path.clone()));
    let cache = ParsedCache::default();
    stamp_versions(files.iter_mut(), &cache, MIN_COST);
    assert_eq!(reads(&cache), 3, "one read for each checkout");
    for file in &files {
        let head = file.repo.as_ref().unwrap().head.unwrap();
        assert_eq!(
            file.version,
            head.commit.min(file.modified),
            "{:?}",
            file.path
        );
    }
}

/// An index that could not be read a moment (git held it locked) is read again next time; only
/// an index that was read and refused is remembered.
#[test]
fn an_index_that_could_not_be_read_is_tried_again() {
    let world = World::new();
    let repo = world.root().join("repo");
    fs::create_dir(&repo).unwrap();
    git(&repo, None, &["init", "-q"]);
    fs::write(repo.join("readme.md"), "# R").unwrap();
    git(&repo, None, &["add", "readme.md"]);
    let cache = ParsedCache::default();
    let locked = |_: &Path| None;
    assert!(staged_read(&cache, STAGED_BUDGET, &repo, 20, &locked).is_none());
    assert!(
        cache.state.lock().unwrap().parsed.is_empty(),
        "nothing remembered"
    );
    let staged = staged_in(&cache, STAGED_BUDGET, &repo, 20).unwrap();
    assert!(staged.contains_key("readme.md"));
}

/// Issue #414: the indexer's writes hold the write lock from their start, so "Mark all as read"
/// (a write from the panel's connection) waits for a batch instead of making it fail half-way.
#[test]
fn an_indexer_write_holds_the_lock_from_its_start() {
    let mut w = World::new();
    let file = w.dir.path().join("index.db");
    let panel = open_reader(&file).unwrap();
    panel.busy_timeout(Duration::ZERO).unwrap();
    let tx = write(&mut w.db).unwrap();
    let refused = set_baseline(&panel, 1).unwrap_err();
    assert_eq!(
        refused.sqlite_error_code(),
        Some(rusqlite::ErrorCode::DatabaseBusy),
        "the panel's write must wait for the indexer's batch"
    );
    tx.commit().unwrap();
    set_baseline(&panel, 1).unwrap();
}

/// Issue #414: a clone pointed at another repository (its `origin` changed) stops hiding that
/// repository's documents at the next walk, although none of its files changed.
#[test]
fn a_changed_origin_is_noticed_at_the_next_walk() {
    let mut world = World::new();
    let config =
        |url: &str| format!("[core]\n\tbare = false\n[remote \"origin\"]\n\turl = {url}\n");
    world.write("one/.git/config", config("https://example.com/me/repo"), 1);
    world.write("two/.git/config", config("https://example.com/me/repo"), 1);
    world.write("one/plan.md", "# Plan\n\nold tulip", 5);
    world.write("two/plan.md", "# Plan\n\nnew tulip", 9);
    world.sync();
    assert_eq!(
        world.newest(false),
        ["plan.md"],
        "one repository: the newest only"
    );
    world.write("one/.git/config", config("https://example.com/me/fork"), 1);
    world.sync();
    assert_eq!(world.newest(false).len(), 2, "two repositories now");
    assert_eq!(world.find("old "), ["plan.md"]);
}

/// Issue #414: only the first 2 MB are indexed, but an edit past them is still a change of the
/// document, so the panel can mark it Changed.
#[test]
fn an_edit_past_the_indexed_part_changes_the_document() {
    let mut world = World::new();
    let mut text = b"# Long\n\n".to_vec();
    text.resize(MAX_TEXT as usize + 100_000, b'a');
    world.write("long.md", &text, 5);
    world.sync();
    let changed =
        |world: &World| newest(&world.db, false, 5, None, |_| Some(true)).unwrap()[0].changed;
    let before = changed(&world);
    *text.last_mut().unwrap() = b'b';
    world.write("long.md", &text, 9);
    world.sync();
    assert!(changed(&world) > before, "the edit past 2 MB is a change");
    // A touch alone (same bytes, newer time) still is not.
    let after = changed(&world);
    world.write("long.md", &text, 20);
    world.sync();
    assert_eq!(changed(&world), after);
}

/// The tables as version 2 or 3 made them (#420, #428), with what is in them now.
fn as_version(db: &Connection, version: i64) {
    db.execute_batch(
        "CREATE TABLE d(id INTEGER PRIMARY KEY, hash BLOB NOT NULL UNIQUE, title TEXT NOT NULL,
                        changed INTEGER NOT NULL, report INTEGER NOT NULL,
                        -- The `files.key` whose name and folder stand for the document.
                        key TEXT NOT NULL);
         INSERT INTO d SELECT id, hash, title, changed, report, key FROM docs;
         DROP TABLE docs; ALTER TABLE d RENAME TO docs;
         CREATE INDEX docs_changed ON docs(changed);
         CREATE TABLE f(id INTEGER PRIMARY KEY, key TEXT NOT NULL UNIQUE, path TEXT NOT NULL,
                        size INTEGER NOT NULL, modified INTEGER NOT NULL,
                        doc INTEGER NOT NULL, twin INTEGER NOT NULL,
                        -- When this copy's text was written.
                        version INTEGER NOT NULL);
         INSERT INTO f SELECT id, key, path, size, modified, doc, twin, version FROM files;
         DROP TABLE files; ALTER TABLE f RENAME TO files;
         CREATE INDEX files_doc ON files(doc); CREATE INDEX files_twin ON files(twin);
         CREATE TABLE s(baseline INTEGER NOT NULL, roots TEXT NOT NULL DEFAULT '',
                        -- Words may still be in the file until it is merged.
                        leftover INTEGER NOT NULL DEFAULT 0);
         INSERT INTO s SELECT baseline, roots, leftover FROM state;
         DROP TABLE state; ALTER TABLE s RENAME TO state;
         DROP TABLE gone;",
    )
    .unwrap();
    db.pragma_update(None, "user_version", version).unwrap();
}

/// The panel may ask before the indexer has opened an index of the version before.
#[test]
fn whoever_opens_an_index_of_the_version_before_first_brings_it_up_to_date() {
    let start = now_ms() as i64;
    for panel_first in [true, false] {
        let mut world = World::new();
        let file = world.dir.path().join("index.db");
        world.write("a.md", "# A", 1);
        world.sync();
        set_baseline(&world.db, 42).unwrap();
        as_version(&world.db, READ_BY_PATH);
        let (first, second) = match panel_first {
            true => (open_reader(&file).unwrap(), open(&file).unwrap()),
            false => (open(&file).unwrap(), open_reader(&file).unwrap()),
        };
        for db in [&first, &second] {
            assert_eq!(
                names(&newest(db, false, 5, None, |_| Some(true)).unwrap()),
                ["a.md"]
            );
            assert_eq!(baseline(db).unwrap(), 42, "kept, not rebuilt");
            assert!(
                !is_tidy(db).unwrap(),
                "an older file may hold removed paths"
            );
            let hit = &newest(db, false, 5, None, |_| Some(true)).unwrap()[0];
            assert_eq!(hit.since, hit.changed);
            assert!(!hit.read);
            // No walk has noted yet what each path holds.
            let walked: i64 = db
                .query_row("SELECT walked FROM state", [], |row| row.get(0))
                .unwrap();
            assert!(walked <= -start);
        }
    }
}

/// A file dated next year was not given its text next year: it can be read now.
#[test]
fn a_file_dated_ahead_can_be_read_after_the_update() {
    let mut world = World::new();
    let ahead = now_ms() / 1_000 + 1_000_000;
    world.write("ahead.md", "# Ahead", ahead);
    world.sync();
    as_version(&world.db, READ_BY_PATH);
    world.db = open(&world.dir.path().join("index.db")).unwrap();
    let hit = &newest(&world.db, false, 5, None, |_| Some(true)).unwrap()[0];
    assert!(hit.since <= now_ms());
}

/// Titles were read by other rules before: each document is read once more, and nothing else changes.
#[test]
fn an_index_with_titles_by_the_old_rules_reads_each_document_once_more() {
    let mut world = World::new();
    let text = "---\ntitle: Café\n# note\n---\n\nzebra";
    // The copy that stands for the document (a report) is not the newest one.
    let report = world.write("plans/a.md", text, 1);
    world.write("b.md", text, 5);
    world.write("c.md", "# Other", 3);
    let opened = || HashMap::from([(seen_key(&report), now_ms())]);
    let roots = [world.root()];
    let walk = |db: &mut Connection| sync_opened(db, &roots, &free(&NO_STOP), &opened).unwrap();
    walk(&mut world.db);
    let list = |db: &Connection| newest(db, false, 9, None, |_| Some(true)).unwrap();
    let right = list(&world.db);
    assert!(right.iter().any(|hit| hit.title == "Café"));
    world
        .db
        .execute("UPDATE docs SET title='note' WHERE title='Café'", [])
        .unwrap();
    let old = list(&world.db);
    world
        .db
        .pragma_update(None, "user_version", TITLED_BY_MARKS)
        .unwrap();
    // The panel opens it first, and lists what is there until the indexer has read the files.
    let file = world.dir.path().join("index.db");
    assert_eq!(list(&open_reader(&file).unwrap()), old);
    world.db = open(&file).unwrap();
    assert_eq!(list(&world.db), old);
    assert_eq!(walk(&mut world.db), 2, "one file for each document");
    assert_eq!(list(&world.db), right, "same file, times and read marks");
    assert_eq!(world.find("zebra"), ["a.md"]);
    assert_eq!(walk(&mut world.db), 0, "once");
}

/// The file that was opened goes on standing for its document, also when the first walk after the
/// update reads another copy before it: that one was never opened, so the document would be new.
#[test]
fn a_newer_copy_does_not_take_over_a_document_read_before_the_update() {
    for known_before in [true, false] {
        let mut world = World::new();
        let text = "---\ntitle: Plan\n# note\n---\n\nzebra";
        let plan = world.write("plan.md", text, 5);
        if known_before {
            world.write("copy of plan.md", text, 1);
        }
        world.sync();
        world
            .db
            .execute("UPDATE docs SET title='note'", [])
            .unwrap();
        world
            .db
            .pragma_update(None, "user_version", TITLED_BY_MARKS)
            .unwrap();
        world.db = open(&world.dir.path().join("index.db")).unwrap();
        world.write("copy of plan.md", text, 9);
        assert_eq!(world.sync(), 2);
        let hits = newest(&world.db, false, 9, None, |_| Some(true)).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].path, plan, "{known_before}");
        assert_eq!(hits[0].title, "Plan");
        assert_eq!(world.find("zebra "), ["plan.md"]);
        assert_eq!(world.sync(), 0);
    }
}

/// A document that had no words before the update takes them from any copy, as it did.
#[test]
fn a_document_without_words_takes_them_from_any_copy_after_the_update() {
    let mut world = World::new();
    let text = "# Same\n\ntulip";
    let first = world.write("here/a.md", text, 3);
    world.write("drive/b.md", text, 2);
    world.write("other/c.md", text, 1);
    let roots = ["here", "drive", "other"].map(|name| world.root().join(name));
    world.sync_roots(&roots);
    let away = ["away", "gone"].map(|name| world.root().join(name));
    fs::rename(&roots[1], &away[0]).unwrap();
    fs::rename(&roots[2], &away[1]).unwrap();
    fs::remove_file(first).unwrap();
    world.sync_roots(&roots);
    assert!(world.find("tulip ").is_empty());
    world
        .db
        .pragma_update(None, "user_version", TITLED_BY_MARKS)
        .unwrap();
    world.db = open(&world.dir.path().join("index.db")).unwrap();
    // Not the one it is listed at.
    fs::rename(&away[1], &roots[2]).unwrap();
    world.sync_roots(&roots);
    assert_eq!(world.find("tulip "), ["c.md"]);
}

#[test]
fn an_index_of_prefix_hashes_reads_its_long_files_again() {
    let mut world = World::new();
    let mut text = b"# Long\n\n".to_vec();
    text.resize(MAX_TEXT as usize + 100_000, b'a');
    world.write("long.md", &text, 5);
    world.sync();
    // As version 2 left it: the hash of the first 2 MB only.
    let prefix: [u8; 32] = Sha256::digest(&text[..MAX_TEXT as usize]).into();
    world
        .db
        .execute("UPDATE docs SET hash=?", [&prefix[..]])
        .unwrap();
    let before = newest(&world.db, false, 5, None, |_| Some(true)).unwrap()[0].changed;
    as_version(&world.db, PREFIX_HASHED);
    world.db = open(&world.dir.path().join("index.db")).unwrap();
    // An identical copy is the same document, and the text did not change.
    world.write("copy.md", &text, 6);
    world.sync();
    let hits = newest(&world.db, false, 5, None, |_| Some(true)).unwrap();
    assert_eq!(hits.len(), 1, "one document, not two");
    assert_eq!(hits[0].changed, before, "reading it again is not a change");
}

/// Issue #414: SQLite clears a deleted row where it is, but not the copy that stays behind when
/// it moves the row to another page. Only writing the file anew removes that copy.
#[test]
fn a_removed_path_leaves_no_copy_in_the_unused_part_of_a_page() {
    let mut world = World::new();
    let mut dice = 1u64;
    for round in 0..20 {
        let tx = write(&mut world.db).unwrap();
        for n in 0..300 {
            // Scattered names of many lengths, the same in every run: they make SQLite move rows.
            dice = dice.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1);
            let pad = "x".repeat((dice >> 58) as usize);
            let kind = ["zanzibar", "keep"][usize::from(n % 3 == 0)];
            let key = format!("{:06x}{pad}{kind}{round}", dice >> 40);
            tx.execute(
                "INSERT INTO files(key,path,size,modified,doc,twin,version)
                     VALUES(?1,?1,1,1,?2,?2,1)",
                params![key, round * 300 + n],
            )
            .unwrap();
        }
        tx.execute("DELETE FROM files WHERE key LIKE '%zanzibar%'", [])
            .unwrap();
        tx.commit().unwrap();
    }
    assert!(checkpoint(&world.db));
    assert!(
        world.file_holds("zanzibar"),
        "without a copy left behind this test proves nothing"
    );
    untidy(&world.db).unwrap();
    assert!(tidy(&mut world.db, &free(&NO_STOP)).unwrap());
    assert!(is_tidy(&world.db).unwrap());
    assert!(!world.file_holds("zanzibar"));
    let kept: i64 = world
        .db
        .query_row("SELECT count(*) FROM files", [], |row| row.get(0))
        .unwrap();
    assert_eq!(kept, 20 * 100);
}

/// The path of a removed copy is cleaned up too, although its document stays with another copy.
#[test]
fn a_removed_copy_leaves_the_index_to_be_tidied() {
    let mut world = World::new();
    // The newer one is read first and stands for the document.
    world.write("one.md", "# Same", 2);
    let copy = world.write("two.md", "# Same", 1);
    world.sync();
    assert!(is_tidy(&world.db).unwrap());
    fs::remove_file(&copy).unwrap();
    let paths = HashSet::from([copy]);
    let roots = [world.root()];
    touch(&mut world.db, &paths, &roots, &free(&NO_STOP)).unwrap();
    assert_eq!(world.newest(false), ["one.md"]);
    assert!(!is_tidy(&world.db).unwrap());
}

/// A document whose file was removed while its other copy could not be read (a drive that is not
/// plugged in) must not go on being found by the name and folder of the removed file.
#[test]
fn a_removed_name_does_not_stay_with_a_copy_that_cannot_be_read() {
    let mut world = World::new();
    let text = "# Same\n\ntulip";
    let removed = world.write("here/quokka/numbat.md", text, 2);
    world.write("drive/plain.md", text, 1);
    let roots = [world.root().join("here"), world.root().join("drive")];
    world.sync_roots(&roots);
    assert_eq!(world.find("numbat "), ["numbat.md"]);
    // Unplugged, as in the test of missing folders above.
    let away = world.root().join("away");
    fs::rename(&roots[1], &away).unwrap();
    fs::remove_file(removed).unwrap();
    world.sync_roots(&roots);
    assert_eq!(world.newest(false), ["plain.md"]);
    for word in ["numbat", "quokka"] {
        assert!(world.find(&format!("{word} ")).is_empty(), "{word}");
        assert!(!world.file_holds(word), "{word} is still in the file");
    }
    fs::rename(&away, &roots[1]).unwrap();
    assert_eq!(world.sync_roots(&roots), 1, "read again");
    for word in ["plain ", "tulip "] {
        assert_eq!(world.find(word), ["plain.md"], "{word}");
    }
    assert_eq!(world.sync_roots(&roots), 0);
}

/// A document left without words is found again by the first copy of it that can be read: the same
/// file moved, or a copy on another drive that comes back, not only the one it is listed at.
#[test]
fn any_copy_that_can_be_read_gives_the_words_back() {
    for moved in [true, false] {
        let mut world = World::new();
        let text = "# Same\n\ntulip";
        let first = world.write("here/a.md", text, 3);
        world.write("drive/b.md", text, 2);
        world.write("other/c.md", text, 1);
        let roots = ["here", "drive", "other"].map(|name| world.root().join(name));
        world.sync_roots(&roots);
        let away = ["away", "gone"].map(|name| world.root().join(name));
        fs::rename(&roots[1], &away[0]).unwrap();
        fs::rename(&roots[2], &away[1]).unwrap();
        let now = if moved {
            fs::rename(first, world.root().join("here/moved.md")).unwrap();
            "moved.md"
        } else {
            fs::remove_file(first).unwrap();
            world.sync_roots(&roots);
            assert!(world.find("tulip ").is_empty());
            fs::rename(&away[1], &roots[2]).unwrap();
            "c.md"
        };
        world.sync_roots(&roots);
        assert_eq!(world.find("tulip "), [now]);
        assert_eq!(world.newest(false), [now]);
        assert_eq!(world.sync_roots(&roots), 0);
    }
}

/// Of several copies left, one that can be read stands for the document, so it stays findable.
#[test]
fn a_copy_that_can_be_read_stands_before_one_that_cannot() {
    let mut world = World::new();
    let text = "# Same\n\ntulip";
    let removed = world.write("here/a.md", text, 3);
    world.write("drive/b.md", text, 2);
    let kept = world.write("here/z.md", text, 1);
    let roots = [world.root().join("here"), world.root().join("drive")];
    world.sync_roots(&roots);
    fs::rename(&roots[1], world.root().join("away")).unwrap();
    fs::remove_file(removed).unwrap();
    world.sync_roots(&roots);
    let hits = find(&world.db, &Query::parse("tulip "), 20, None).unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0].path, kept);
}

/// The index cannot be cleaned up while something else writes to it: that is not a failure, and
/// the next tidy finishes.
#[test]
fn a_busy_index_is_tidied_later() {
    let mut world = World::new();
    world.db.busy_timeout(Duration::ZERO).unwrap();
    world.write("one.md", "# Alpha", 1);
    world.sync();
    untidy(&world.db).unwrap();
    let mut panel = open_reader(&world.dir.path().join("index.db")).unwrap();
    let tx = write(&mut panel).unwrap();
    assert!(tidy(&mut world.db, &free(&NO_STOP)).unwrap());
    assert!(!is_tidy(&world.db).unwrap());
    tx.commit().unwrap();
    assert!(tidy(&mut world.db, &free(&NO_STOP)).unwrap());
    assert!(is_tidy(&world.db).unwrap());
    assert_eq!(world.newest(false), ["one.md"]);
}

/// A rewrite that fails, as on a full disk, leaves the index untidy but its log emptied: the log
/// would go on filling the disk.
#[test]
fn a_failed_rewrite_leaves_no_log_behind() {
    let mut world = World::new();
    world.write("one.md", "# Alpha\n\nkookaburra", 1);
    world.sync();
    let log = world.dir.path().join("index.db-wal");
    let logged = || fs::metadata(&log).map_or(0, |log| log.len());
    untidy(&world.db).unwrap();
    assert!(logged() > 0);
    // `VACUUM` attaches a temporary database, so it fails where none may be attached.
    let attached = |most: i32| {
        // SAFETY: the connection is open, and this only reads and sets a number in it.
        unsafe {
            rusqlite::ffi::sqlite3_limit(
                world.db.handle(),
                rusqlite::ffi::SQLITE_LIMIT_ATTACHED,
                most,
            )
        }
    };
    let usual = attached(0);
    assert!(!rewrite(&world.db).unwrap());
    let (db, stop) = (&mut world.db, free(&NO_STOP));
    assert!(tidy(db, &stop).unwrap());
    assert!(!is_tidy(db).unwrap());
    assert_eq!(logged(), 0);
    // SAFETY: as above.
    unsafe {
        rusqlite::ffi::sqlite3_limit(db.handle(), rusqlite::ffi::SQLITE_LIMIT_ATTACHED, usual)
    };
    assert!(tidy(db, &stop).unwrap());
    assert!(is_tidy(db).unwrap());
}
