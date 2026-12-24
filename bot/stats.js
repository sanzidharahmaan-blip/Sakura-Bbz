"use strict";
// Bot-side runtime counters (own code). Pure in-memory, no network, no
// disk writes — safe to call on every event. Exposed as
// global.GoatBot.stats so status/uptime code can read real numbers
// instead of guessing. Counters reset on process restart by design.

const state = {
	startedAt: Date.now(),
	events: 0,
	eventsByType: {},
	lastEventAt: 0,
	lastMessageAt: 0,
	commands: 0,
	commandsByName: {},
	lastCommandAt: 0,
	errors: 0,
	lastErrorAt: 0,
	lastErrorWhere: null
};

function recordEvent(event, now = Date.now()) {
	if (!event || typeof event !== "object")
		return;
	state.events++;
	const type = typeof event.type === "string" && event.type ? event.type : "unknown";
	state.eventsByType[type] = (state.eventsByType[type] || 0) + 1;
	state.lastEventAt = now;
	if (type === "message" || type === "message_reply")
		state.lastMessageAt = now;
}

function recordCommand(commandName, now = Date.now()) {
	state.commands++;
	if (commandName)
		state.commandsByName[commandName] = (state.commandsByName[commandName] || 0) + 1;
	state.lastCommandAt = now;
}

function recordError(where, now = Date.now()) {
	state.errors++;
	state.lastErrorAt = now;
	state.lastErrorWhere = where || null;
}

function snapshot(now = Date.now()) {
	return {
		startedAt: state.startedAt,
		uptimeMs: Math.max(0, now - state.startedAt),
		events: state.events,
		eventsByType: { ...state.eventsByType },
		lastEventAt: state.lastEventAt || null,
		lastEventAgoMs: state.lastEventAt ? now - state.lastEventAt : null,
		lastMessageAt: state.lastMessageAt || null,
		commands: state.commands,
		commandsByName: { ...state.commandsByName },
		lastCommandAt: state.lastCommandAt || null,
		errors: state.errors,
		lastErrorAt: state.lastErrorAt || null,
		lastErrorWhere: state.lastErrorWhere
	};
}

function _reset(now = Date.now()) {
	state.startedAt = now;
	state.events = 0;
	state.eventsByType = {};
	state.lastEventAt = 0;
	state.lastMessageAt = 0;
	state.commands = 0;
	state.commandsByName = {};
	state.lastCommandAt = 0;
	state.errors = 0;
	state.lastErrorAt = 0;
	state.lastErrorWhere = null;
}

module.exports = { recordEvent, recordCommand, recordError, snapshot, _reset, _state: state };
