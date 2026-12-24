"use strict";
// Listener health guard (own code, no E2EE dependency).
//
// Problem it watches for: the MQTT socket dies silently — process alive,
// dashboard up, but no events ever arrive again. The reference bot
// detected this by comparing regular vs E2EE traffic; we have no E2EE
// signal (e2ee disabled), and plain silence also happens legitimately
// (quiet night, no messages). So by default this guard only DETECTS and
// logs the silence; it does not reconnect on its own. Reconnecting into
// a session Facebook may have revoked is exactly what deepens a block,
// so the refresh path is opt-in via config:
//
//   "healthGuard": {
//     "enable": true,              // watch + log (default true)
//     "silenceMinutes": 60,        // no event for this long = suspicious
//     "cooldownMinutes": 30,       // min gap between guard actions
//     "refreshOnSilence": false    // true = also refresh the listener
//   }
//
// When refreshOnSilence is true, the caller-supplied refresh() runs at
// most once per cooldown. refresh() must reuse the existing session
// (stopListening + listenMqtt), never a fresh login.

const stats = require("./stats.js");

let timer = null;
let lastActionAt = 0;
let startedAt = 0;
let refreshFn = null;
let logFn = null;
let opts = null;

function normalizeOptions(config) {
	const cfg = (config && config.healthGuard) || {};
	const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
	return {
		enable: cfg.enable !== false,
		silenceMs: num(cfg.silenceMinutes, 60) * 60 * 1000,
		cooldownMs: num(cfg.cooldownMinutes, 30) * 60 * 1000,
		refreshOnSilence: cfg.refreshOnSilence === true,
		checkMs: num(cfg.checkMinutes, 5) * 60 * 1000
	};
}

// Pure decision, exported for tests: given the counters and the clock,
// should the guard act now, and how?
function evaluate({ now, lastEventAt, guardStartedAt, lastAction, options }) {
	if (!options.enable)
		return { act: false, reason: "disabled" };
	// Grace period after (re)start: no events yet is normal while the
	// listener is still connecting / syncing backlog.
	const reference = Math.max(lastEventAt || 0, guardStartedAt || 0);
	if (!reference || now - reference < options.silenceMs)
		return { act: false, reason: "not-silent" };
	if (lastAction && now - lastAction < options.cooldownMs)
		return { act: false, reason: "cooldown" };
	return {
		act: true,
		reason: "silence",
		silenceMs: now - reference,
		refresh: options.refreshOnSilence === true
	};
}

async function tick(now = Date.now()) {
	if (!opts)
		return { act: false, reason: "not-started" };
	const decision = evaluate({
		now,
		lastEventAt: stats._state.lastEventAt,
		guardStartedAt: startedAt,
		lastAction: lastActionAt,
		options: opts
	});
	if (!decision.act)
		return decision;
	lastActionAt = now;
	const mins = Math.round(decision.silenceMs / 60000);
	if (logFn)
		logFn.warn("HEALTH", `No MQTT event for ${mins} min — listener may be silently dead${decision.refresh ? ", refreshing listener (same session)" : " (log only; set healthGuard.refreshOnSilence=true to auto-refresh)"}`);
	if (decision.refresh && typeof refreshFn === "function") {
		try {
			await refreshFn();
			if (logFn)
				logFn.info("HEALTH", "Listener refresh done");
		} catch (err) {
			stats.recordError("health.refresh");
			if (logFn)
				logFn.err("HEALTH", "Listener refresh failed", err);
		}
	}
	return decision;
}

function start({ config, refresh, log } = {}) {
	stop();
	opts = normalizeOptions(config);
	if (!opts.enable)
		return false;
	refreshFn = typeof refresh === "function" ? refresh : null;
	logFn = log || null;
	startedAt = Date.now();
	lastActionAt = 0;
	timer = setInterval(() => { tick().catch(() => {}); }, opts.checkMs);
	if (timer.unref)
		timer.unref();
	return true;
}

function stop() {
	if (timer)
		clearInterval(timer);
	timer = null;
}

function snapshot(now = Date.now()) {
	const lastEventAt = stats._state.lastEventAt || null;
	return {
		running: !!timer,
		refreshOnSilence: !!(opts && opts.refreshOnSilence),
		silenceThresholdMs: opts ? opts.silenceMs : null,
		lastEventAt,
		silenceMs: lastEventAt ? now - lastEventAt : (startedAt ? now - startedAt : null),
		lastActionAt: lastActionAt || null
	};
}

module.exports = { start, stop, tick, evaluate, normalizeOptions, snapshot, _reset() { stop(); opts = null; refreshFn = null; logFn = null; lastActionAt = 0; startedAt = 0; } };
