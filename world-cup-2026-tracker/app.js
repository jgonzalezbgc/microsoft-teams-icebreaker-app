/*
 * World Cup 2026 Tracker
 * - Fetches the schedule + scores from TheSportsDB (free, CORS-enabled) at runtime.
 * - Renders every match with its kickoff converted to Pacific Daylight Time (PDT).
 * - Auto-refreshes scores on an interval and fires browser notifications when one
 *   of the watched teams (default: Colombia, Canada, Germany, England, Argentina)
 *   is about to play, kicks off, scores, or finishes.
 *
 * Why runtime fetching instead of a hardcoded fixture list: scores must update
 * automatically, and the page runs in the user's browser where network access is
 * open. The provider owns match data; this app owns time conversion + notifications.
 */

'use strict';

// ---------- Settings (persisted in localStorage) ----------

const DEFAULT_SETTINGS = {
  watched: ['Colombia', 'Canada', 'Germany', 'England', 'Argentina'],
  intervalSec: 60,
  apiKey: '3',        // TheSportsDB free/public test key
  leagueId: '4429',   // TheSportsDB league id for the FIFA World Cup
  season: '2026',
};

const SETTINGS_KEY = 'wc2026.settings';
const NOTIFIED_KEY = 'wc2026.notified'; // de-dupe store so reloads don't re-spam

function loadSettings() {
  try {
    const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
    return { ...DEFAULT_SETTINGS, ...saved };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function saveSettings(s) {
  localStorage.setItem(SETTINGS_KEY, JSON.stringify(s));
}

let settings = loadSettings();

// Tracks what we've already notified about, keyed by `${eventId}:${phase}`.
const notified = new Set(JSON.parse(localStorage.getItem(NOTIFIED_KEY) || '[]'));
function markNotified(key) {
  notified.add(key);
  localStorage.setItem(NOTIFIED_KEY, JSON.stringify([...notified]));
}

// Last seen score per event id, used to detect goals between polls.
const lastScore = new Map();

// ---------- Time helpers (PDT) ----------

const PDT_TZ = 'America/Los_Angeles'; // resolves to PDT during the summer tournament

const pdtDateTimeFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: PDT_TZ, weekday: 'short', month: 'short', day: 'numeric',
  hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
});
const pdtDayFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: PDT_TZ, weekday: 'long', month: 'long', day: 'numeric',
});
const pdtTimeFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: PDT_TZ, hour: 'numeric', minute: '2-digit', timeZoneName: 'short',
});
// Stable yyyy-mm-dd key in PDT, for grouping matches by Pacific calendar day.
const pdtKeyFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: PDT_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
});

/**
 * Build a Date (UTC instant) from a TheSportsDB event. The API exposes UTC fields
 * dateEvent (YYYY-MM-DD) + strTime (HH:MM:SS), and sometimes strTimestamp.
 * Returns null if no usable time is present.
 */
function parseKickoff(ev) {
  if (ev.strTimestamp) {
    // strTimestamp has no zone suffix but is UTC; append Z so JS treats it as such.
    const iso = ev.strTimestamp.includes('Z') || /[+-]\d\d:?\d\d$/.test(ev.strTimestamp)
      ? ev.strTimestamp
      : ev.strTimestamp.replace(' ', 'T') + 'Z';
    const d = new Date(iso);
    if (!isNaN(d)) return d;
  }
  if (ev.dateEvent) {
    const time = ev.strTime && ev.strTime !== '00:00:00' ? ev.strTime : '00:00:00';
    const d = new Date(`${ev.dateEvent}T${time}Z`);
    if (!isNaN(d)) return d;
  }
  return null;
}

// ---------- Match status classification ----------

const FINISHED = new Set(['FT', 'AET', 'PEN', 'MATCH FINISHED', 'FINISHED', 'AFTER ET', 'AWARDED']);
const LIVE = new Set(['1H', '2H', 'HT', 'ET', 'BT', 'P', 'LIVE', 'IN PLAY', 'PEN.']);

function classify(ev, kickoff) {
  const raw = (ev.strStatus || ev.strProgress || '').trim().toUpperCase();
  if (FINISHED.has(raw)) return 'final';
  if (LIVE.has(raw) || /^\d+'?\+?\d*$/.test(raw)) return 'live'; // numeric minute => live
  if (raw === 'NS' || raw === 'NOT STARTED' || raw === '') {
    // Fall back to clock if status is unhelpful.
    if (kickoff) {
      const now = Date.now();
      if (now > kickoff.getTime() + 150 * 60000) return 'final'; // ~2.5h after KO
      if (now >= kickoff.getTime()) return 'live';
    }
    return 'upcoming';
  }
  return 'upcoming';
}

// ---------- Watched team matching ----------

function watchedSet() {
  return new Set(settings.watched.map((t) => t.trim().toLowerCase()).filter(Boolean));
}
function isWatchedTeam(name, set) {
  if (!name) return false;
  return set.has(name.trim().toLowerCase());
}
function matchTouchesWatched(ev, set) {
  return isWatchedTeam(ev.strHomeTeam, set) || isWatchedTeam(ev.strAwayTeam, set);
}

// ---------- Data fetching ----------

let allEvents = [];

function dataUrl() {
  const { apiKey, leagueId, season } = settings;
  return `https://www.thesportsdb.com/api/v1/json/${encodeURIComponent(apiKey)}/eventsseason.php?id=${encodeURIComponent(leagueId)}&s=${encodeURIComponent(season)}`;
}

async function fetchEvents() {
  setStatus('Loading matches…');
  let res;
  try {
    res = await fetch(dataUrl(), { cache: 'no-store' });
  } catch (e) {
    setStatus('Network error reaching the data provider. Will retry on next refresh.', true);
    return;
  }
  if (!res.ok) {
    setStatus(`Data provider returned HTTP ${res.status}. Check the API key in Settings.`, true);
    return;
  }
  let json;
  try {
    json = await res.json();
  } catch {
    setStatus('Could not parse the data provider response.', true);
    return;
  }

  const events = json && json.events;
  if (!events || events.length === 0) {
    setStatus(
      'No matches returned for this league/season. Open Settings and verify the ' +
      'League ID and Season for your data provider.', true);
    allEvents = [];
    render();
    return;
  }

  // Sort chronologically; events without a parseable time sink to the bottom.
  allEvents = events
    .map((ev) => ({ ev, kickoff: parseKickoff(ev) }))
    .sort((a, b) => (a.kickoff?.getTime() ?? Infinity) - (b.kickoff?.getTime() ?? Infinity));

  detectAndNotify();
  render();
  setStatus('');
  document.getElementById('last-updated').textContent =
    'Updated ' + pdtTimeFmt.format(new Date());
}

// ---------- Notifications ----------

function notificationsEnabled() {
  return 'Notification' in window && Notification.permission === 'granted';
}

function fire(title, body, tag) {
  if (!notificationsEnabled()) return;
  try {
    new Notification(title, { body, tag });
  } catch { /* some browsers throw if not from a user gesture; ignore */ }
}

/**
 * Compare the freshly fetched data against remembered state and fire notifications
 * for watched teams: imminent kickoff, kickoff/live, goals (any team), and full time.
 */
function detectAndNotify() {
  if (!notificationsEnabled()) return;
  const set = watchedSet();
  const now = Date.now();

  for (const { ev, kickoff } of allEvents) {
    const watched = matchTouchesWatched(ev, set);
    const fixture = `${ev.strHomeTeam} vs ${ev.strAwayTeam}`;
    const id = ev.idEvent;
    const status = classify(ev, kickoff);
    const scoreKey = `${ev.intHomeScore ?? ''}-${ev.intAwayScore ?? ''}`;

    if (watched) {
      // Imminent: within 30 min of kickoff and not started.
      if (kickoff && status === 'upcoming') {
        const mins = (kickoff.getTime() - now) / 60000;
        if (mins > 0 && mins <= 30 && !notified.has(`${id}:soon`)) {
          fire('⚽ Match starting soon', `${fixture}\n${pdtTimeFmt.format(kickoff)}`, `${id}:soon`);
          markNotified(`${id}:soon`);
        }
      }
      // Kickoff / live.
      if (status === 'live' && !notified.has(`${id}:live`)) {
        fire('🔴 Kickoff', `${fixture} is underway`, `${id}:live`);
        markNotified(`${id}:live`);
      }
      // Full time.
      if (status === 'final' && !notified.has(`${id}:final`)) {
        fire('🏁 Full time', `${fixture} — ${ev.intHomeScore ?? 0}-${ev.intAwayScore ?? 0}`, `${id}:final`);
        markNotified(`${id}:final`);
      }
    }

    // Goal detection: score changed since last poll while live (watched teams only).
    if (watched && status === 'live' && lastScore.has(id) && lastScore.get(id) !== scoreKey) {
      fire('⚽ GOAL!', `${fixture}\n${ev.intHomeScore ?? 0}-${ev.intAwayScore ?? 0}`, `${id}:goal:${scoreKey}`);
    }
    if (ev.intHomeScore != null || ev.intAwayScore != null) {
      lastScore.set(id, scoreKey);
    }
  }
}

async function requestNotificationPermission() {
  if (!('Notification' in window)) {
    setStatus('This browser does not support notifications.', true);
    return;
  }
  const perm = await Notification.requestPermission();
  updateNotifyButton();
  if (perm === 'granted') {
    fire('Notifications on', 'You will be alerted about your watched teams.', 'wc-test');
  }
}

function updateNotifyButton() {
  const btn = document.getElementById('notify-btn');
  if (notificationsEnabled()) {
    btn.textContent = '🔔 Notifications on';
    btn.classList.add('enabled');
  } else {
    btn.textContent = '🔔 Enable notifications';
    btn.classList.remove('enabled');
  }
}

// ---------- Rendering ----------

function setStatus(msg, isError = false) {
  const el = document.getElementById('status-bar');
  el.textContent = msg;
  el.classList.toggle('error', !!isError && !!msg);
}

function teamRow(name, score, watched) {
  const star = watched ? '<span class="star" title="watched">★</span>' : '';
  const cls = watched ? 'name is-watched' : 'name';
  const s = score == null || score === '' ? '' : score;
  return `<div class="team">${star}<span class="${cls}">${escapeHtml(name || 'TBD')}</span>
            <span class="score">${escapeHtml(String(s))}</span></div>`;
}

function escapeHtml(str) {
  return str.replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function badge(status) {
  if (status === 'live') return '<span class="badge live">● LIVE</span>';
  if (status === 'final') return '<span class="badge final">FULL TIME</span>';
  return '<span class="badge upcoming">UPCOMING</span>';
}

function render() {
  const root = document.getElementById('schedule');
  const set = watchedSet();
  const watchedOnly = document.getElementById('watched-only').checked;

  const visible = allEvents.filter(({ ev }) => !watchedOnly || matchTouchesWatched(ev, set));

  renderNextWatched(set);

  if (visible.length === 0) {
    root.innerHTML = '<p style="color:var(--muted);margin-top:1.5rem">No matches to show.</p>';
    return;
  }

  // Group by PDT calendar day.
  const groups = new Map();
  for (const item of visible) {
    const key = item.kickoff ? pdtKeyFmt.format(item.kickoff) : 'tbd';
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }

  let html = '';
  for (const [key, items] of groups) {
    const heading = key === 'tbd'
      ? 'Date to be confirmed'
      : pdtDayFmt.format(items[0].kickoff);
    html += `<section class="day-group"><h2 class="day-heading">${escapeHtml(heading)}</h2>`;
    for (const { ev, kickoff } of items) {
      const status = classify(ev, kickoff);
      const watched = matchTouchesWatched(ev, set);
      const timeStr = kickoff
        ? `<span class="pdt">${escapeHtml(pdtTimeFmt.format(kickoff))}</span>`
        : '<span class="pdt">TBD</span>';
      const venue = [ev.strVenue, ev.strCity].filter(Boolean).join(', ');
      const group = ev.strGroup ? `Group ${escapeHtml(ev.strGroup.replace(/group/i, '').trim())}` : '';

      html += `<article class="match ${watched ? 'watched' : ''} ${status === 'live' ? 'live' : ''}">
        <div class="match-time">${timeStr}</div>
        <div class="teams">
          ${teamRow(ev.strHomeTeam, ev.intHomeScore, isWatchedTeam(ev.strHomeTeam, set))}
          ${teamRow(ev.strAwayTeam, ev.intAwayScore, isWatchedTeam(ev.strAwayTeam, set))}
        </div>
        <div class="match-meta">
          ${badge(status)}
          ${group ? `<div>${group}</div>` : ''}
          ${venue ? `<div>${escapeHtml(venue)}</div>` : ''}
        </div>
      </article>`;
    }
    html += '</section>';
  }
  root.innerHTML = html;
}

function renderNextWatched(set) {
  const banner = document.getElementById('next-watched');
  const now = Date.now();
  const upcoming = allEvents.find(({ ev, kickoff }) =>
    matchTouchesWatched(ev, set) && kickoff && kickoff.getTime() >= now);

  if (!upcoming) { banner.classList.add('hidden'); return; }
  const { ev, kickoff } = upcoming;
  banner.classList.remove('hidden');
  banner.innerHTML =
    `Next watched match: <strong>${escapeHtml(ev.strHomeTeam)} vs ${escapeHtml(ev.strAwayTeam)}</strong>
     — ${escapeHtml(pdtDateTimeFmt.format(kickoff))}`;
}

function renderWatchedLegend() {
  document.getElementById('watched-legend').innerHTML =
    'Watching: ' + settings.watched.map((t) => `<span class="chip">${escapeHtml(t)}</span>`).join(', ');
}

// ---------- Auto-refresh loop ----------

let pollTimer = null;
function startPolling() {
  if (pollTimer) clearInterval(pollTimer);
  const ms = Math.max(15, Number(settings.intervalSec) || 60) * 1000;
  pollTimer = setInterval(fetchEvents, ms);
}

// ---------- Settings dialog wiring ----------

function openSettings() {
  document.getElementById('set-watched').value = settings.watched.join(', ');
  document.getElementById('set-interval').value = settings.intervalSec;
  document.getElementById('set-apikey').value = settings.apiKey;
  document.getElementById('set-league').value = settings.leagueId;
  document.getElementById('set-season').value = settings.season;
  document.getElementById('settings-dialog').showModal();
}

function applySettingsFromForm() {
  settings = {
    watched: document.getElementById('set-watched').value.split(',').map((s) => s.trim()).filter(Boolean),
    intervalSec: Number(document.getElementById('set-interval').value) || 60,
    apiKey: document.getElementById('set-apikey').value.trim() || '3',
    leagueId: document.getElementById('set-league').value.trim() || '4429',
    season: document.getElementById('set-season').value.trim() || '2026',
  };
  saveSettings(settings);
  renderWatchedLegend();
  startPolling();
  fetchEvents();
}

// ---------- Init ----------

function init() {
  document.getElementById('data-source-label').textContent = 'Data: TheSportsDB';
  renderWatchedLegend();
  updateNotifyButton();

  document.getElementById('notify-btn').addEventListener('click', requestNotificationPermission);
  document.getElementById('refresh-btn').addEventListener('click', fetchEvents);
  document.getElementById('settings-btn').addEventListener('click', openSettings);
  document.getElementById('watched-only').addEventListener('change', render);

  document.getElementById('settings-dialog').addEventListener('close', (e) => {
    if (document.getElementById('settings-dialog').returnValue === 'save') {
      applySettingsFromForm();
    }
  });

  fetchEvents();
  startPolling();
}

document.addEventListener('DOMContentLoaded', init);
