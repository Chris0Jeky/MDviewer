//! How the document index behaves on large folders (#414). Run by hand: `measure_real_folders`
//! only reads folders that exist, the others write and read invented files:
//!
//! `MDV_SCALE_DIR` (an empty or earlier folder of this test), `MDV_FILES` (default 10,000) and
//! `MDV_ONE_CHECKOUT` (set: one real git repository), then
//! `cargo test --release measure_a_large_folder -- --ignored --nocapture`.
//! Prints numbers; `docs/design/DOCUMENT_INDEX.md` ("Large folders") holds the recorded ones.

use super::*;
use std::cell::RefCell;
use std::time::{Instant, SystemTime};

static NO_STOP: AtomicBool = AtomicBool::new(false);

/// A small fixed random sequence, so every run writes and asks the same.
pub(super) struct Dice(pub u64);

impl Dice {
    pub fn next(&mut self) -> f64 {
        self.0 = self.0.wrapping_add(0x9e37_79b9_7f4a_7c15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        ((z ^ (z >> 31)) >> 11) as f64 / (1u64 << 53) as f64
    }
    pub fn below(&mut self, n: usize) -> usize {
        ((self.next() * n as f64) as usize).min(n - 1)
    }
}

const VOCABULARY: f64 = 60_000.0;

/// An invented word: rank 0 is the most common.
pub(super) fn word(rank: usize) -> String {
    const START: [&str; 20] = [
        "b", "c", "d", "f", "g", "h", "j", "k", "l", "m", "n", "p", "r", "s", "t", "v", "w", "z",
        "br", "st",
    ];
    const VOWEL: [&str; 5] = ["a", "e", "i", "o", "u"];
    // Spread the ranks, so that words with one beginning are common and rare ones.
    let mut n = (rank * 7_919 + 13) % 1_000_003;
    let mut out = String::new();
    for _ in 0..3 {
        out.push_str(START[n % 20]);
        n /= 20;
        out.push_str(VOWEL[n % 5]);
        n /= 5;
    }
    out
}

/// Words are used as in real text: a few very often, most hardly ever (Zipf's law).
fn some_word(dice: &mut Dice) -> String {
    word((dice.next() * VOCABULARY.ln()).exp() as usize - 1)
}

fn sentence(dice: &mut Dice, words: usize) -> String {
    let words: Vec<String> = (0..words).map(|_| some_word(dice)).collect();
    words.join(" ")
}

/// A document of about `bytes`, with headings, paragraphs, a list and a code block.
fn document(dice: &mut Dice, bytes: usize) -> String {
    let mut text = format!("# {}\n\n", sentence(dice, 5));
    while text.len() < bytes {
        match dice.below(8) {
            0 => text.push_str(&format!("## {}\n\n", sentence(dice, 4))),
            1 => (0..5).for_each(|_| text.push_str(&format!("- {}\n", sentence(dice, 9)))),
            2 => text.push_str(&format!("```\n{}\n```\n\n", sentence(dice, 20))),
            _ => text.push_str(&format!("{}\n\n", sentence(dice, 70))),
        }
    }
    text
}

/// Projects of 250 files, ten to a folder; every fourth is a second clone of the one before it,
/// with one file in ten changed. Times spread over two years. With `one_checkout` all of it is one
/// real, packed git repository instead. Made once, then reused.
fn make(root: &Path, files: usize, one_checkout: bool) {
    if root.join("made").is_file() {
        return;
    }
    let now = SystemTime::now();
    for n in 0..files {
        let project = n / 250;
        let clone = project % 4 == 3 && !one_checkout;
        let project_dir = root.join(format!("project-{project}"));
        if n % 250 == 0 && !one_checkout {
            fs::create_dir_all(project_dir.join(".git")).unwrap();
            let origin = if clone { project - 1 } else { project };
            let config =
                format!("[remote \"origin\"]\n\turl = https://example.invalid/a/{origin}.git\n");
            fs::write(project_dir.join(".git").join("config"), config).unwrap();
        }
        // A clone repeats the text of the project before it.
        let source = if clone && n % 10 != 0 { n - 250 } else { n };
        let mut dice = Dice(source as u64 * 1_000_003);
        // Median about 4 KB, mean about 9 KB, a few far longer: as measured on real folders.
        let spread = (dice.next() + dice.next() + dice.next() - 1.5) * 2.6;
        let text = document(&mut dice, (4_500.0 * spread.exp()) as usize);
        let place = n % 250;
        let name = match place % 5 {
            0 => format!("{}-report.md", word(place)),
            _ => format!("{}-{place}.md", word(place + 300)),
        };
        let dir = project_dir
            .join(word(place % 5))
            .join(word(place % 25 + 40));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join(name);
        fs::write(&path, text).unwrap();
        let age = Duration::from_secs_f64(dice.next() * 63e6);
        let file = File::options().write(true).open(&path).unwrap();
        file.set_modified(now - age).unwrap();
    }
    if one_checkout {
        for args in ["init -q", "add -A", "commit -qm all", "gc -q"] {
            assert!(std::process::Command::new("git")
                .current_dir(root)
                .args(["-c", "user.name=x", "-c", "user.email=x@example.invalid"])
                .args(["-c", "core.autocrlf=false", "-c", "commit.gpgsign=false"])
                .args(args.split(' '))
                .status()
                .is_ok_and(|status| status.success()));
        }
        let config = root.join(".git").join("config");
        let text = fs::read_to_string(&config).unwrap();
        let origin = "[remote \"origin\"]\n\turl = https://example.invalid/a/b.git\n";
        fs::write(config, text + origin).unwrap();
    }
    fs::write(root.join("made"), "").unwrap();
}

/// Peak working set of this process in MB, as Windows reports it.
fn peak_mb() -> String {
    let ask = format!(
        "[int]((Get-Process -Id {}).PeakWorkingSet64/1MB)",
        std::process::id()
    );
    std::process::Command::new("powershell.exe")
        .args(["-NoProfile", "-Command", &ask])
        .output()
        .map(|out| String::from_utf8_lossy(&out.stdout).trim().to_string())
        .unwrap_or_default()
}

fn timed<T>(what: &str, act: impl FnOnce() -> T) -> T {
    let start = Instant::now();
    let out = act();
    eprintln!(
        "{what:<46} {:>10.1} ms",
        start.elapsed().as_secs_f64() * 1e3
    );
    out
}

/// Median and slowest of `rounds` runs.
fn repeated(what: &str, rounds: usize, mut act: impl FnMut() -> usize) {
    let (mut times, mut found) = (Vec::new(), 0);
    for _ in 0..rounds {
        let start = Instant::now();
        found = act();
        times.push(start.elapsed().as_secs_f64() * 1e3);
    }
    let first = times[0];
    times.sort_by(f64::total_cmp);
    eprintln!(
        "{what:<46} {:>10.1} ms   first {first:.1}, slowest {:.1}, {found} found",
        times[times.len() / 2],
        times[times.len() - 1]
    );
}

fn free() -> Control<'static> {
    Control {
        stop: &NO_STOP,
        progress: &|_, _| {},
        pause: &|| {},
    }
}

#[test]
#[ignore = "writes and reads thousands of files"]
fn measure_a_large_folder() {
    let dir = PathBuf::from(std::env::var("MDV_SCALE_DIR").expect("MDV_SCALE_DIR"));
    let files: usize = std::env::var("MDV_FILES").map_or(10_000, |n| n.parse().unwrap());
    let one_checkout = std::env::var("MDV_ONE_CHECKOUT").is_ok();
    let name = if one_checkout { "checkout" } else { "files" };
    let root = dir.join(format!("{name}-{files}"));
    fs::create_dir_all(&root).unwrap();
    timed("write the folder (not the app)", || {
        make(&root, files, one_checkout)
    });
    let file = dir.join(format!("index-{files}.db"));
    remove(&file).unwrap();
    let mut db = open(&file).unwrap();
    let roots = [root.clone()];
    let start = Instant::now();
    let usable = std::cell::Cell::new(None);
    let control = Control {
        progress: &|done, _| {
            if done >= 1_000.min(files) && usable.get().is_none() {
                usable.set(Some(start.elapsed()));
            }
        },
        ..free()
    };
    let changed = timed("first index", || sync(&mut db, &roots, &control).unwrap());
    assert_eq!(changed, files);
    eprintln!("  newest 1,000 readable after {:?}", usable.get().unwrap());
    let size = |file: &Path| fs::metadata(file).map_or(0, |m| m.len()) as f64 / 1e6;
    eprintln!(
        "  {} documents, index {:.0} MB, peak working set {} MB",
        count(&db).unwrap(),
        size(&file),
        peak_mb()
    );
    timed("walk with nothing changed", || {
        assert_eq!(sync(&mut db, &roots, &free()).unwrap(), 0);
    });

    // What the panel asks, on a connection of its own, with the pinned folders as it sends them.
    let reader = timed("open the index for reading", || open_reader(&file).unwrap());
    let pins = Some(&roots[..]);
    let all = |_: &Hit| Some(true);
    repeated("list: 100 newest reports", 9, || {
        newest(&reader, true, 100, pins, all).unwrap().len()
    });
    repeated("list: 100 newest", 9, || {
        newest(&reader, false, 100, pins, all).unwrap().len()
    });
    repeated("list: 2,000 newest", 5, || {
        newest(&reader, false, 2_000, pins, all).unwrap().len()
    });
    repeated("list: unread, everything read since", 5, || {
        newest(&reader, false, 100, pins, |_| Some(false))
            .unwrap()
            .len()
    });
    let text = |words: &[usize]| words.iter().map(|n| word(*n)).collect::<Vec<_>>().join(" ");
    let questions = [
        ("search: one rare word", format!("{} ", word(20_000))),
        ("search: one common word", format!("{} ", word(0))),
        (
            "search: three words",
            format!("{} ", text(&[40, 700, 9_000])),
        ),
        (
            "search: a question of ten words",
            format!("{} ", text(&[0, 1, 3, 9, 20, 60, 150, 900, 4_000, 20_000])),
        ),
        ("search: a phrase", format!("\"{}\"", text(&[0, 1]))),
        ("search while typing: two letters", word(5)[..2].to_string()),
        (
            "search while typing: four letters",
            word(5)[..4].to_string(),
        ),
        (
            "search while typing: words and two letters",
            format!("{} {}", text(&[3, 60]), &word(5)[..2]),
        ),
    ];
    for (what, text) in &questions {
        let query = Query::parse(text);
        repeated(what, 7, || find(&reader, &query, 30, pins).unwrap().len());
    }
    let query = Query::parse(&questions[3].1);
    let hits = find(&reader, &query, 30, pins).unwrap();
    repeated("the matching line of 30 results", 5, || {
        hits.iter()
            .filter(|hit| snippet(&hit.path, &query).is_some())
            .count()
    });

    // One file saved, then a pull that rewrites 500.
    let paths: Vec<PathBuf> = newest(&reader, false, 500, None, all)
        .unwrap()
        .into_iter()
        .map(|hit| hit.path)
        .collect();
    let edit = |path: &Path, mark: &str| {
        let text = fs::read_to_string(path).unwrap();
        fs::write(path, format!("{text}\n{mark}\n")).unwrap();
    };
    let mark = format!("edit{}", now_ms());
    edit(&paths[0], &mark);
    timed("one edited file", || {
        touch(&mut db, &HashSet::from([paths[0].clone()]), &roots, &free()).unwrap()
    });
    timed("clean the word index after one edit", || {
        tidy(&mut db, &free()).unwrap()
    });
    paths.iter().for_each(|path| edit(path, &mark));
    timed("500 edited files", || {
        touch(&mut db, &paths.iter().cloned().collect(), &roots, &free()).unwrap()
    });
    let query = Query::parse(&questions[2].1);
    repeated("search: three words, before the clean-up", 5, || {
        find(&reader, &query, 30, pins).unwrap().len()
    });
    timed("clean the word index after 500 edits", || {
        tidy(&mut db, &free()).unwrap()
    });
    eprintln!(
        "  index {:.0} MB, peak working set {} MB",
        size(&file),
        peak_mb()
    );
}

/// The same first index with the real pause between batches, on a PC that is busy: how long until
/// the first documents are there, and until all are.
#[test]
#[ignore = "takes minutes on a busy PC"]
fn measure_giving_way() {
    let dir = PathBuf::from(std::env::var("MDV_SCALE_DIR").expect("MDV_SCALE_DIR"));
    let files: usize = std::env::var("MDV_FILES").map_or(10_000, |n| n.parse().unwrap());
    let root = dir.join(format!("files-{files}"));
    make(&root, files, false);
    let file = dir.join(format!("index-way-{files}.db"));
    remove(&file).unwrap();
    let mut db = open(&file).unwrap();
    let busy = crate::commands::search::Busy::default();
    let start = Instant::now();
    let marks = RefCell::new(Vec::new());
    let control = Control {
        stop: &NO_STOP,
        progress: &|done, _| {
            if [0, 1_000, 5_000, 10_000, 20_000].contains(&done) {
                marks.borrow_mut().push((done, start.elapsed()));
            }
        },
        pause: &|| busy.give_way(&NO_STOP),
    };
    sync(&mut db, &[root], &control).unwrap();
    eprintln!(
        "{:?}; all {files} after {:?}",
        marks.borrow(),
        start.elapsed()
    );
}

/// The reader's own folders, giving way when the PC is busy as the app does. Start it below normal
/// priority: that is where the app's indexer runs. Only reads the folders, only writes `MDV_DB`,
/// and prints counts, sizes and times, never a name or a word. `MDV_ROOTS` is a JSON file with the
/// folders to read, `MDV_PINS` one with the pinned folders a search names (default: the same),
/// `MDV_ASK` one with the questions to ask.
#[test]
#[ignore = "measures the reader's own folders"]
fn measure_real_folders() {
    let list = |name: &str| -> Option<Vec<String>> {
        let file = std::env::var_os(name)?;
        // The reason would quote the file, and what this prints is shared.
        let list = serde_json::from_slice(&fs::read(file).unwrap()).ok();
        Some(list.unwrap_or_else(|| panic!("{name} is not a list of texts")))
    };
    let folders = |name| list(name).map(|all| all.iter().map(PathBuf::from).collect::<Vec<_>>());
    let roots = folders("MDV_ROOTS").expect("MDV_ROOTS");
    let pins = folders("MDV_PINS").unwrap_or_else(|| roots.clone());
    let file = PathBuf::from(std::env::var_os("MDV_DB").expect("MDV_DB"));
    remove(&file).unwrap();
    let mut db = open(&file).unwrap();
    let busy = crate::commands::search::Busy::default();
    let start = Instant::now();
    let slept = std::cell::Cell::new(std::time::Duration::ZERO);
    let marks = RefCell::new(Vec::new());
    let control = Control {
        stop: &NO_STOP,
        progress: &|done, total| {
            if [0, 50, 1_000, 5_000, 10_000, 20_000].contains(&done) || done == total {
                marks.borrow_mut().push((done, start.elapsed()));
            }
        },
        pause: &|| {
            let start = Instant::now();
            busy.give_way(&NO_STOP);
            slept.set(slept.get() + start.elapsed());
        },
    };
    let read = sync(&mut db, &roots, &control).unwrap();
    let all = start.elapsed();
    let sum = "SELECT count(*), total(size), max(size) FROM files";
    let (files, bytes, largest): (i64, f64, i64) = db
        .query_row(sum, [], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))
        .unwrap();
    eprintln!(
        "{} folders, {files} files of {read}, {:.1} MB, largest {:.1} MB, {} documents",
        roots.len(),
        bytes / 1e6,
        largest as f64 / 1e6,
        count(&db).unwrap()
    );
    eprintln!("files readable after {:?}", marks.borrow());
    eprintln!("full index {all:?}, of it paused {:?}", slept.get());
    let size = fs::metadata(&file).map_or(0, |m| m.len());
    eprintln!(
        "index {:.1} MB, peak working set {} MB",
        size as f64 / 1e6,
        peak_mb()
    );
    timed("walk again", || sync(&mut db, &roots, &control).unwrap());

    // One word each, from the commonest in these documents to rare ones.
    db.execute_batch("CREATE VIRTUAL TABLE temp.vocabulary USING fts5vocab(main, words, row)")
        .unwrap();
    let words: Vec<String> = db
        .prepare(
            "SELECT term FROM temp.vocabulary WHERE doc>1 AND length(term)>2 ORDER BY doc DESC",
        )
        .unwrap()
        .query_map([], |row| row.get(0))
        .unwrap()
        .collect::<Result<_>>()
        .unwrap();
    let spread = |n: usize| ((n as f64 / 199.0 * (words.len() as f64).ln()).exp() as usize) - 1;
    let words: Vec<String> = (0..200).map(|n| format!("{} ", words[spread(n)])).collect();
    drop(db);
    let reader = timed("open the index for reading", || open_reader(&file).unwrap());
    let pins = Some(&pins[..]);
    repeated("list: 100 newest", 9, || {
        newest(&reader, false, 100, pins, |_| Some(true))
            .unwrap()
            .len()
    });
    let ask = |what: &str, questions: &[String]| {
        let (mut found, mut shown) = (Vec::new(), Vec::new());
        for question in questions {
            let query = Query::parse(question);
            let start = Instant::now();
            let hits = find(&reader, &query, 30, pins).unwrap();
            found.push(start.elapsed().as_secs_f64() * 1e3);
            hits.iter().for_each(|hit| drop(snippet(&hit.path, &query)));
            shown.push(start.elapsed().as_secs_f64() * 1e3);
        }
        for (part, mut times) in [("", found), (", with the matching lines", shown)] {
            times.sort_by(f64::total_cmp);
            let at = |share: usize| times[(times.len() - 1) * share / 100];
            eprintln!(
                "{what}{part}: {} asked, median {:.1} ms, 95% {:.1} ms, worst {:.1} ms",
                times.len(),
                at(50),
                at(95),
                at(100)
            );
        }
    };
    for round in ["first time", "again"] {
        ask(&format!("one word, {round}"), &words);
        if let Some(questions) = list("MDV_ASK") {
            ask(&format!("whole questions, {round}"), &questions);
        }
    }
    eprintln!("peak working set {} MB", peak_mb());
}
