"use strict";
// Auto SQLite backup (own code). Our database is sqlite
// (database/data/data.sqlite), so a plain file copy is a valid backup
// as long as no -wal/-shm sidecar holds uncheckpointed data; when a
// -wal file exists it is copied alongside with the same stamp.
//
// Defaults: every 6 hours, keep newest 5, under backups/sqlite/.
// Override via config:
//   "autoBackup": { "enable": true, "intervalHours": 6, "keep": 5 }
// First backup runs shortly after start only if none exists yet or the
// newest is older than the interval — restarting the bot must not spam
// backups or push good ones out of the keep window.

const fs = require("fs");
const path = require("path");

let timer = null;
let logFn = null;
let opts = null;

function normalizeOptions(config, rootDir) {
	const cfg = (config && config.autoBackup) || {};
	const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
	return {
		enable: cfg.enable !== false,
		intervalMs: num(cfg.intervalHours, 6) * 60 * 60 * 1000,
		keep: Math.max(1, Math.floor(num(cfg.keep, 5))),
		source: cfg.source
			? path.resolve(rootDir, cfg.source)
			: path.join(rootDir, "database", "data", "data.sqlite"),
		dir: cfg.dir
			? path.resolve(rootDir, cfg.dir)
			: path.join(rootDir, "backups", "sqlite")
	};
}

function stamp(date = new Date()) {
	const p = (n) => String(n).padStart(2, "0");
	return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
}

function listBackups(dir) {
	try {
		return fs.readdirSync(dir)
			.filter((f) => /^data-\d{8}-\d{6}\.sqlite$/.test(f))
			.sort();
	} catch {
		return [];
	}
}

function prune(dir, keep) {
	const files = listBackups(dir);
	const excess = files.slice(0, Math.max(0, files.length - keep));
	for (const f of excess) {
		for (const suffix of ["", "-wal", "-shm"]) {
			try { fs.unlinkSync(path.join(dir, f + suffix)); } catch { }
		}
	}
	return excess;
}

// One backup run. Returns the created file name, or null when skipped
// (no source DB — e.g. mongodb mode — or backup still fresh).
function runOnce(options, now = Date.now(), { force = false } = {}) {
	if (!fs.existsSync(options.source))
		return null;
	fs.mkdirSync(options.dir, { recursive: true });
	if (!force) {
		const existing = listBackups(options.dir);
		if (existing.length) {
			const newest = path.join(options.dir, existing[existing.length - 1]);
			if (now - fs.statSync(newest).mtimeMs < options.intervalMs)
				return null;
		}
	}
	const name = `data-${stamp(new Date(now))}.sqlite`;
	const dest = path.join(options.dir, name);
	// Copy to a temp name first so a crash mid-copy never leaves a
	// half-written file that looks like a good backup.
	const tmp = dest + ".tmp";
	fs.copyFileSync(options.source, tmp);
	fs.renameSync(tmp, dest);
	for (const suffix of ["-wal", "-shm"]) {
		if (fs.existsSync(options.source + suffix)) {
			try { fs.copyFileSync(options.source + suffix, dest + suffix); } catch { }
		}
	}
	prune(options.dir, options.keep);
	return name;
}

function start({ config, rootDir = process.cwd(), log } = {}) {
	stop();
	opts = normalizeOptions(config, rootDir);
	logFn = log || null;
	if (!opts.enable)
		return false;
	const run = (force) => {
		try {
			const name = runOnce(opts, Date.now(), { force });
			if (name && logFn)
				logFn.info("BACKUP", `SQLite backup saved: backups/sqlite/${name} (keep ${opts.keep})`);
		} catch (err) {
			if (logFn)
				logFn.err("BACKUP", "SQLite backup failed", err);
		}
	};
	// First check 1 minute after start (let the DB settle), then on the
	// interval. runOnce itself skips when the newest backup is fresh.
	const first = setTimeout(() => run(false), 60 * 1000);
	if (first.unref)
		first.unref();
	timer = setInterval(() => run(false), opts.intervalMs);
	if (timer.unref)
		timer.unref();
	return true;
}

function stop() {
	if (timer)
		clearInterval(timer);
	timer = null;
}

module.exports = { start, stop, runOnce, listBackups, prune, normalizeOptions, _reset() { stop(); opts = null; logFn = null; } };
