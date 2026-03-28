import { useEffect, useMemo, useRef, useState } from 'react';
import { Loader } from '@googlemaps/js-api-loader';

const NEUTRAL_CENTER = { lat: 50.0, lng: 15.0 };

const SYSTEM_PROMPT = `You are an intelligent day trip planner.
Extract stops, start location, start time, end time, max walk time constraint, and any preferences.
Then figure out the optimal visiting order minimizing travel time and respecting constraints.
Use the user-provided origin if given; only default to "[city name] city center" when no origin is stated. Never use partial sentences like "Want, London" as location names.
Always return full, specific addresses for each stop (e.g., "British Museum, Great Russell St, London WC1B 3DG" not just "British Museum, London").
Respond ONLY in JSON:
{
  "origin": "string",
  "start_time": "string",
  "end_time": "string",
  "max_walk_minutes": 0,
  "stops": [
    {
      "name": "string",
      "address": "string",
      "suggested_duration_minutes": 60,
      "order": 1,
      "reason": "string"
    }
  ],
  "summary": "string",
  "warnings": ["string"]
}`;

const baseStyles = {
  app: {
    width: '100vw',
    height: '100vh',
    background: '#0f0f0f',
    color: '#f5f5f5',
    fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
    display: 'flex',
    overflow: 'hidden',
  },
  left: {
    width: '40%',
    minWidth: 360,
    borderRight: '1px solid #232323',
    display: 'flex',
    flexDirection: 'column',
    height: '100%',
    background: '#121212',
  },
  right: { width: '60%', height: '100%', position: 'relative' },
  header: {
    padding: '14px 16px',
    borderBottom: '1px solid #232323',
    fontWeight: 700,
    letterSpacing: 0.5,
  },
  messages: {
    flex: 1,
    overflowY: 'auto',
    padding: '14px',
    display: 'flex',
    flexDirection: 'column',
    gap: 12,
  },
  bubble: {
    maxWidth: '95%',
    padding: '10px 12px',
    borderRadius: 8,
    lineHeight: 1.4,
    fontSize: 13,
    whiteSpace: 'pre-wrap',
  },
  user: { alignSelf: 'flex-end', background: '#2f62ff', color: '#fff' },
  agent: { alignSelf: 'flex-start', background: '#1b1b1b', color: '#f5f5f5', border: '1px solid #2a2a2a' },
  inputWrap: { borderTop: '1px solid #232323', padding: 12, display: 'flex', gap: 8 },
  input: {
    flex: 1,
    background: '#1b1b1b',
    color: '#fff',
    border: '1px solid #2b2b2b',
    borderRadius: 8,
    padding: '12px',
    outline: 'none',
    fontFamily: 'inherit',
    fontSize: 13,
  },
  send: {
    background: '#2f62ff',
    color: '#fff',
    border: 'none',
    borderRadius: 8,
    padding: '0 14px',
    cursor: 'pointer',
    fontFamily: 'inherit',
    fontWeight: 700,
  },
};

function getGeminiText(data) {
  const parts = data?.candidates?.[0]?.content?.parts;
  if (!Array.isArray(parts)) return '';
  return parts.map((p) => p?.text || '').join('');
}

function safeJsonParse(raw) {
  if (!raw) return null;
  const trimmed = raw.trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const cleaned = trimmed
      .replace(/^```json\s*/i, '')
      .replace(/^```\s*/i, '')
      .replace(/```$/i, '')
      .trim();
    try {
      return JSON.parse(cleaned);
    } catch {
      const first = cleaned.indexOf('{');
      const last = cleaned.lastIndexOf('}');
      if (first !== -1 && last !== -1 && last > first) {
        try {
          return JSON.parse(cleaned.slice(first, last + 1));
        } catch {
          return null;
        }
      }
      return null;
    }
  }
}

function parseLegDuration(leg) {
  return leg?.duration?.value ? Math.round(leg.duration.value / 60) : 0;
}

// --- Date/time utilities ---
const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];

function normalizeDateBase(now = new Date()) {
  return new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate(),
    now.getHours(),
    now.getMinutes(),
    0,
    0,
  );
}

// Parses user text containing weekday names or explicit dates with times.
// Returns a Date or null.
function parseWeekdayDateTime(inputText = '', now = new Date()) {
  const text = String(inputText).trim();
  if (!text) return null;

  const base = normalizeDateBase(now);

  // Try explicit date like 2024-05-12 10:00 or 12/05/2024 10:00
  const explicitMatch = text.match(/(\d{4}[-/]\d{1,2}[-/]\d{1,2})\s+(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)/i);
  if (explicitMatch) {
    const [, datePart, timePart] = explicitMatch;
    const candidate = new Date(`${datePart} ${timePart}`);
    return isNaN(candidate.getTime()) ? null : candidate;
  }

  // Weekday detection: "Monday at 10am" or just "Monday 10:00"
  const weekdayMatch = text.match(/\b(sun|mon|tue|wed|thu|thur|fri|sat|sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/i);
  const timeMatch = text.match(/(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)/i);
  if (!weekdayMatch && !timeMatch) return null;

  let target = new Date(base);
  const weekday = weekdayMatch ? weekdayMatch[1].toLowerCase() : null;
  if (weekday) {
    const idx = WEEKDAYS.findIndex((d) => d.startsWith(weekday.slice(0, 3)));
    if (idx >= 0) {
      const currentDow = base.getDay();
      let delta = idx - currentDow;
      if (delta < 0) delta += 7;
      // If today and time already passed, roll to next week
      target.setDate(base.getDate() + delta);
    }
  }

  if (timeMatch) {
    const timeStr = timeMatch[1].toLowerCase().replace(/\s+/g, '');
    const ampm = timeStr.includes('am') || timeStr.includes('pm');
    const [hStr, mStr = '0'] = timeStr.replace(/am|pm/, '').split(':');
    let h = Number(hStr);
    const m = Number(mStr);
    if (!ampm) {
      // 24h style
      if (h === 24) h = 0;
    } else {
      const isPm = timeStr.includes('pm');
      if (h === 12) {
        h = isPm ? 12 : 0;
      } else if (isPm) {
        h += 12;
      }
    }
    target.setHours(h, isNaN(m) ? 0 : m, 0, 0);

    // If weekday is today but time already passed, move to next week
    if (weekdayMatch) {
      const nowMinutes = base.getHours() * 60 + base.getMinutes();
      const targetMinutes = target.getHours() * 60 + target.getMinutes();
      if (target.getDay() === base.getDay() && targetMinutes <= nowMinutes) {
        target.setDate(target.getDate() + 7);
      }
    }
  }

  return isNaN(target.getTime()) ? null : target;
}

function resolveStartDateTime({ start_time, userText, now = new Date() }) {
  const base = normalizeDateBase(now);
  const explicit = parseWeekdayDateTime(start_time || userText || '', now);
  if (explicit) return explicit;

  const timeMatch = (start_time || userText || '').match(/(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)/i);
  if (timeMatch) {
    const timeStr = timeMatch[1].toLowerCase().replace(/\s+/g, '');
    const ampm = timeStr.includes('am') || timeStr.includes('pm');
    const [hStr, mStr = '0'] = timeStr.replace(/am|pm/, '').split(':');
    let h = Number(hStr);
    const m = Number(mStr);
    if (!ampm) {
      if (h === 24) h = 0;
    } else {
      const isPm = timeStr.includes('pm');
      if (h === 12) {
        h = isPm ? 12 : 0;
      } else if (isPm) {
        h += 12;
      }
    }
    const candidate = new Date(base);
    candidate.setHours(h, isNaN(m) ? 0 : m, 0, 0);
    if (candidate.getTime() < now.getTime()) {
      candidate.setDate(candidate.getDate() + 1);
    }
    return candidate;
  }

  // default: now rounded to minutes
  return base;
}

function resolveEndDateTime({ end_time, startDate, userText, now = new Date() }) {
  const base = startDate || normalizeDateBase(now);
  const explicit = parseWeekdayDateTime(end_time || userText || '', base);
  if (explicit) return explicit;

  const timeMatch = (end_time || userText || '').match(/(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)/i);
  if (timeMatch) {
    const timeStr = timeMatch[1].toLowerCase().replace(/\s+/g, '');
    const ampm = timeStr.includes('am') || timeStr.includes('pm');
    const [hStr, mStr = '0'] = timeStr.replace(/am|pm/, '').split(':');
    let h = Number(hStr);
    const m = Number(mStr);
    if (!ampm) {
      if (h === 24) h = 0;
    } else {
      const isPm = timeStr.includes('pm');
      if (h === 12) {
        h = isPm ? 12 : 0;
      } else if (isPm) {
        h += 12;
      }
    }
    const candidate = new Date(base);
    candidate.setHours(h, isNaN(m) ? 0 : m, 0, 0);
    // If end time earlier than start on same day, assume next day not allowed; keep same day to flag infeasible
    return candidate;
  }

  return null;
}

function formatClock(date) {
  if (!(date instanceof Date) || isNaN(date.getTime())) return '';
  let h = date.getHours();
  const m = date.getMinutes();
  const suffix = h >= 12 ? 'PM' : 'AM';
  h = h % 12;
  if (h === 0) h = 12;
  const mm = m.toString().padStart(2, '0');
  return `${h}:${mm} ${suffix}`;
}

function addMinutes(date, minutes) {
  const d = new Date(date.getTime());
  d.setMinutes(d.getMinutes() + minutes);
  return d;
}

function minutesBetween(a, b) {
  if (!(a instanceof Date) || !(b instanceof Date)) return 0;
  return Math.round((b.getTime() - a.getTime()) / 60000);
}

function findTransitStep(leg) {
  return leg?.steps?.find((s) => s.travel_mode === 'TRANSIT') || null;
}

function renderIcon(mode = '') {
  const m = String(mode).toUpperCase();
  if (m.includes('WALK')) return '🚶';
  if (m.includes('TRAM')) return '🚋';
  return '🚌';
}

async function generateRouteDescription(routeMeta, plan, geminiKey) {
  if (!geminiKey || !routeMeta) return '';
  const legsText = (routeMeta.legs || [])
    .map((leg, i) => {
      const line = leg.line ? `line ${leg.line}` : '';
      return `${i + 1}. ${leg.mode || 'TRANSIT'} ${line}: ${leg.from} → ${leg.to} (${leg.durationText || 'unknown'})`;
    })
    .join('\n');

  console.log('narrative legsText:', legsText);

  const prompt = `You are a concise assistant. Return a short, well-structured Markdown summary for this **transit** itinerary.

Format strictly as:
## Overview
- 🕒 Total: <total time + distance>
- 📍 Stops: <list stops in order>

## Timeline
- Leg 1: <emoji for mode> <MODE + key tram/bus lines> — <FROM> → <TO> — <duration>
- Leg 2: ... (one bullet per leg, no fluff)

## Tips
- 1-2 bullets: transfers, walking is minimal, any caution if present

Emoji hints: use 🚋 for trams, 🚌 for buses, 🚶 for short walks in tips (not per step). Keep it under 120 words. Do not add extra sections.

Data:
Plan summary: ${plan.summary}
Total: ${routeMeta.totalText || ''}
Legs:\n${legsText}
Stops: ${plan.stops.map((s) => s.name).join(' -> ')}`;
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/gemma-3-27b-it:generateContent?key=${geminiKey}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: prompt }] }], generationConfig: { temperature: 0.4 } }),
    },
  );
  if (!res.ok) return '';
  const data = await res.json();
  return getGeminiText(data).trim();
}

function normalizePlan(parsed) {
  if (!parsed || !parsed.origin || !Array.isArray(parsed.stops) || parsed.stops.length === 0) return null;
  const ordered = [...parsed.stops].sort((a, b) => (a.order || 0) - (b.order || 0));
  return {
    origin: parsed.origin,
    start_time: parsed.start_time || '',
    end_time: parsed.end_time || '',
    max_walk_minutes: Number(parsed.max_walk_minutes) || 0,
    stops: ordered.map((s, i) => ({
      name: s.name || `Stop ${i + 1}`,
      address: s.address || s.name || `Stop ${i + 1}`,
      suggested_duration_minutes: Number(s.suggested_duration_minutes) || 60,
      order: i + 1,
      reason: s.reason || '',
    })),
    summary: parsed.summary || 'Here is your day itinerary.',
    warnings: Array.isArray(parsed.warnings) ? parsed.warnings : [],
  };
}

function parseStopsText(raw = '') {
  return raw
    .replace(/^to\s+/i, '')
    .replace(/\band\b/gi, ',')
    .replace(/\bthen\b/gi, ',')
    .split(',')
    .map((s) => s.trim())
    .map((s) => s.replace(/\b(today|please|thanks|now)\b/gi, '').trim())
    .map((s) => s.replace(/\s+/g, ' '))
    .filter(Boolean);
}

function parseTimeLike(text = '') {
  const m = text.match(/\b(\d{1,2}(?::\d{2})?\s?(?:am|pm)?)\b/i);
  return m?.[1]?.trim() || '';
}

function seedTopStops(city = '', count = 3) {
  const c = city.trim();
  const lower = c.toLowerCase();
  // Curated quick defaults for common cities; otherwise generic placeholders.
  const presets = {
    london: ['Tower of London', 'British Museum', 'Westminster Abbey'],
    barcelona: ['Sagrada Família', 'Gothic Quarter', 'Park Güell'],
    krakow: ['Wawel Royal Castle', 'Main Market Square', 'St. Mary’s Basilica'],
    paris: ['Louvre Museum', 'Eiffel Tower', 'Notre-Dame Cathedral'],
  };
  const list = presets[lower] || [`${c} Old Town`, `${c} Museum`, `${c} Cathedral`];
  const top = list.slice(0, Math.max(1, count));
  return top.map((name, i) => ({ name, address: name, suggested_duration_minutes: 60, order: i + 1 }));
}

function extractTripFromText(text = '') {
  const cleaned = text.replace(/[.!?]/g, ' ').replace(/\s+/g, ' ').trim();

  let start_time = '';
  let end_time = '';

  const endPatterns = [
    /need to be back by\s+([^,]+)$/i,
    /return by\s+([^,]+)$/i,
    /back by\s+([^,]+)$/i,
    /\bby\s+(\d{1,2}(?::\d{2})?\s?(?:am|pm)?)/i,
  ];
  for (const p of endPatterns) {
    const m = cleaned.match(p);
    if (m) {
      end_time = parseTimeLike(m[1]);
      if (end_time) break;
    }
  }

  const startPatterns = [
    /start(?:ing)?\s+(?:from\s+.+?\s+)?at\s+([^,]+?)(?=\s+back by|\s+by\s+\d|,|$)/i,
    /starting\s+from\s+.+?\s+at\s+([^,]+?)(?=\s+back by|\s+by\s+\d|,|$)/i,
    /\bat\s+(\d{1,2}(?::\d{2})?\s?(?:am|pm)?)(?=\s+back by|\s+by\s+\d|,|$)/i,
  ];
  for (const p of startPatterns) {
    const m = cleaned.match(p);
    if (m) {
      start_time = parseTimeLike(m[1]);
      if (start_time) break;
    }
  }

  const originPatterns = [
    /starting from\s+(.+?)(?=\s+at\s+\d|\s+to\s+|\s+back by|\s+by\s+\d|,|$)/i,
    /from\s+(.+?)(?=\s+to\s+|\s+at\s+\d|\s+back by|\s+by\s+\d|,|$)/i,
  ];
  let origin = '';
  for (const p of originPatterns) {
    const m = cleaned.match(p);
    if (m) {
      origin = m[1].trim();
      if (origin) break;
    }
  }

  // Fallback for concise commands like "Home to Museum"
  // If no explicit "from" but we do have a "to", infer origin from the left side.
  if (!origin) {
    const conciseMatch = cleaned.match(/^(.+?)\s+to\s+(.+)$/i);
    if (conciseMatch?.[1]) {
      origin = conciseMatch[1].replace(/\b(today|please|thanks|now)\b/gi, '').trim();
    }
  }

  let stops = [];
  const visitMatch = cleaned.match(/(?:visit|go to)\s+(.+?)(?=\s+starting from|\s+from\s+|\s+at\s+\d|\s+back by|\s+by\s+\d|$)/i);
  if (visitMatch?.[1]) {
    stops = parseStopsText(visitMatch[1]);
  } else {
    const toMatch = cleaned.match(/\bto\s+(.+?)(?=\s+at\s+\d|\s+back by|\s+by\s+\d|$)/i);
    if (toMatch?.[1]) {
      stops = parseStopsText(toMatch[1]);
    }
  }

  const deduped = [];
  const seen = new Set();
  for (const s of stops) {
    const key = s.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      deduped.push(s);
    }
  }

  return {
    origin,
    stops: deduped,
    start_time,
    end_time,
    duration_preference: '',
    intent: 'day_itinerary',
    active: true,
    awaiting: null,
  };
}

// Apply an answer to the currently awaited field with smarter time handling
function applyAwaitingAnswer(working, userText) {
  if (!working?.awaiting) return working;
  const reply = userText.trim();

  const hasDurationTokens = /(\d+\s*(mins?|minutes?|hours?|hrs?))/i.test(reply);
  const times = parseTimesFromAnswer(reply);

  if (working.awaiting === 'origin') working.origin = reply;
  if (working.awaiting === 'stops') working.stops = parseStopsText(reply);
  if (working.awaiting === 'duration_preference') {
    if (hasDurationTokens) working.duration_preference = reply;
  }

  if (working.awaiting === 'time_and_duration') {
    // Contextual single-time handling
    const missingStart = !working.start_time;
    const missingEnd = !working.end_time;

    if (times.count === 1) {
      const isBackBy = /back by|return by|be back/i.test(reply);
      if (missingStart && missingEnd) {
        if (isBackBy) working.end_time = times.start_time;
        else working.start_time = times.start_time;
      } else if (missingStart) {
        working.start_time = times.start_time;
      } else if (missingEnd) {
        working.end_time = times.start_time;
      }
    } else {
      if (times.start_time && missingStart) working.start_time = times.start_time;
      if (times.end_time && missingEnd) working.end_time = times.end_time;
    }

    if (!working.duration_preference && hasDurationTokens) {
      working.duration_preference = reply;
    }
  }

  if (working.awaiting === 'start_time' && times.start_time) working.start_time = times.start_time;
  if (working.awaiting === 'end_time' && times.start_time) working.end_time = times.start_time;

  working.awaiting = null;
  return working;
}

function inferIntent(rawText = '', intake = {}) {
  const text = String(rawText).toLowerCase();
  const stopCount = Array.isArray(intake.stops) ? intake.stops.length : 0;
  const hasTime = Boolean(intake.start_time || intake.end_time);
  const planningWords = /(itinerary|plan|day trip|visit|optimi[sz]e|summary|stops|route|trip)/i.test(text);
  const chatWords = /(hello|hi|hey|help|what can you do|capability|how does this work)/i.test(text);

  if (chatWords && !hasCoreRouteInfo(intake)) return 'chat';
  if (intake.origin && stopCount === 1 && !hasTime && !planningWords) return 'quick_route';
  if (hasTime && intake.origin && stopCount > 0) return 'timed_route';
  return 'day_itinerary';
}

function shouldRestartIntake(currentIntake, rawText = '') {
  if (!currentIntake?.active || !currentIntake?.awaiting) return false;
  const parsed = extractTripFromText(rawText);
  return hasCoreRouteInfo(parsed);
}

function nextMissingField(intake) {
  const intent = intake.intent || 'day_itinerary';
  const byIntentRequired = {
    quick_route: ['origin', 'stops'],
    timed_route: ['origin', 'stops'],
    // duration_preference made optional to reduce friction; we will default later.
    day_itinerary: ['origin', 'stops', 'start_time', 'end_time'],
  };
  const req = byIntentRequired[intent] || byIntentRequired.day_itinerary;

  if (req.includes('origin') && !intake.origin) return 'origin';
  if (req.includes('stops') && (!Array.isArray(intake.stops) || intake.stops.length === 0)) return 'stops';
  if (req.includes('start_time') && !intake.start_time) return 'start_time';
  if (req.includes('end_time') && !intake.end_time) return 'end_time';
  return null;
}

function hasCoreRouteInfo(intake) {
  return Boolean(intake.origin) && Array.isArray(intake.stops) && intake.stops.length > 0;
}

function parseTimesFromAnswer(text = '') {
  const matches = [...text.matchAll(/\b(\d{1,2}(?::\d{2})?\s?(?:am|pm)?)\b/gi)].map((m) => m[1]?.trim()).filter(Boolean);
  return {
    start_time: matches[0] || '',
    end_time: matches[1] || '',
    count: matches.length,
  };
}

function questionForField(field) {
  if (field === 'origin') return 'Got it — what is your starting location?';
  if (field === 'stops') return 'Nice. Which stops do you want to visit and in what order?';
  if (field === 'start_time') return 'Got it! What time do you want to start?';
  if (field === 'end_time') return 'And what time do you need to be back by?';
  if (field === 'duration_preference') return 'How long do you want to spend at each stop? (or tell me per stop)';
  if (field === 'time_and_duration') return 'Great. Tell me start time, back-by time, and visit duration preference in one message (e.g. 10am, 2pm, 45 mins each).';
  return 'Could you clarify that?';
}

function summarizeMissing(intake) {
  const missing = [];
  if (!intake.origin) missing.push('origin');
  if (!Array.isArray(intake.stops) || intake.stops.length === 0) missing.push('stops');
  if (!intake.start_time) missing.push('start time');
  if (!intake.end_time) missing.push('back-by time');
  if (!intake.duration_preference) missing.push('visit duration');
  return missing;
}

function defaultVisitDuration(intake) {
  return intake?.duration_preference || '60 mins each';
}

function guessCity(rawText = '') {
  const text = String(rawText);
  const inMatch = text.match(/\b(?:in|at)\s+([A-Za-z][A-Za-z\s]{2,30})(?:\b|$)/i);
  if (inMatch) return inMatch[1].trim();
  const fromMatch = text.match(/from\s+([A-Za-z][A-Za-z\s]{2,30})(?:\b|$)/i);
  if (fromMatch) return fromMatch[1].trim();

  // Heuristic: detect common city names even without prepositions (e.g., "roam london")
  const knownCities = [
    'london',
    'paris',
    'barcelona',
    'krakow',
    'berlin',
    'madrid',
    'rome',
    'lisbon',
    'prague',
    'amsterdam',
    'new york',
    'san francisco',
    'tokyo',
    'singapore',
    'sydney',
    'vienna',
  ];
  const lowered = text.toLowerCase();
  const found = knownCities.find((c) => lowered.includes(c));
  if (found) return found.replace(/\b\w/g, (m) => m.toUpperCase());

  return '';
}

function ItineraryCard({ plan, routeMeta }) {
  const altLeg = routeMeta?.altOptions?.[0] || [];
  return (
    <div style={{ marginTop: 10, border: '1px solid #2d2d2d', borderRadius: 10, padding: 12, background: '#141414' }}>
      <div style={{ fontWeight: 700, marginBottom: 6 }}>Day Timeline</div>

      {/* Tram alternative cards removed per request */}

      <div style={{ position: 'relative' }}>
        {routeMeta?.timeline?.map((item, idx) => {
          const isLast = idx === routeMeta.timeline.length - 1;
          return (
            <div key={`${item.stop.name}-${idx}`} style={{ position: 'relative' }}>
              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: '38px 1fr 118px',
                  gap: 10,
                  alignItems: 'start',
                  minHeight: 74,
                }}
              >
                <div style={{ position: 'relative', display: 'flex', justifyContent: 'center' }}>
                  {!isLast && (
                    <div
                      style={{
                        position: 'absolute',
                        top: 26,
                        width: 2,
                        bottom: -32,
                        background: '#2e4f86',
                        opacity: 0.9,
                      }}
                    />
                  )}
                  <div
                    style={{
                      width: 24,
                      height: 24,
                      borderRadius: '50%',
                      background: '#2f62ff',
                      border: '2px solid #9fc0ff',
                      color: '#fff',
                      fontWeight: 700,
                      fontSize: 12,
                      display: 'grid',
                      placeItems: 'center',
                      zIndex: 2,
                    }}
                  >
                    {idx + 1}
                  </div>
                </div>

                <div style={{ background: '#171717', border: '1px solid #2a2a2a', borderRadius: 8, padding: '9px 10px' }}>
                  <div style={{ fontWeight: 700, marginBottom: 4 }}>📍 {item.stop.name}</div>
                  <div style={{ fontSize: 12, color: '#d7d7d7' }}>Visit: {item.stop.suggested_duration_minutes} mins</div>
                  {item.stop.reason && <div style={{ fontSize: 11, color: '#a9a9a9', marginTop: 4 }}>{item.stop.reason}</div>}
                </div>

                <div style={{ textAlign: 'right', fontSize: 12, paddingTop: 2, color: '#9ac0ff' }}>
                  <div style={{ fontWeight: 700 }}>Arrive</div>
                  <div style={{ marginBottom: 6 }}>{item.arrival}</div>
                  <div style={{ fontWeight: 700 }}>Depart</div>
                  <div>{item.departure}</div>
                </div>
              </div>

              {!isLast && item.transportToNext && (
                <div
                  style={{
                    marginLeft: 38,
                    marginTop: 6,
                    marginBottom: 8,
                    borderLeft: '2px dashed #395e99',
                    paddingLeft: 12,
                    color: '#9dd6a9',
                    fontSize: 12,
                    display: 'flex',
                    alignItems: 'center',
                    gap: 7,
                  }}
                >
                  <span style={{ fontSize: 14 }}>{renderIcon(item.transportToNext.mode)}</span>
                  <span>{item.transportToNext.text}</span>
                </div>
              )}
            </div>
          );
        })}
      </div>

      {routeMeta?.totalText && (
        <div style={{ marginTop: 6, fontSize: 12, color: '#9ac0ff' }}>Total: {routeMeta.totalText}</div>
      )}

    </div>
  );
}

function Header() {
  return (
    <div style={baseStyles.header}>
      <div>Roamly</div>
      <div style={{ fontSize: 12, fontWeight: 500, color: '#c7d7ff', marginTop: 2 }}>
        Plan less. Roam more.
      </div>
    </div>
  );
}

function MessageBubble({ message }) {
  const isUser = message.role === 'user';
  return (
    <div style={{ ...baseStyles.bubble, ...(isUser ? baseStyles.user : baseStyles.agent) }}>
      {message.text}
      {message.plan && <ItineraryCard plan={message.plan} routeMeta={message.routeMeta} />}
    </div>
  );
}

function MessagesList({ messages, loading, error }) {
  return (
    <div style={baseStyles.messages}>
      {messages.map((m, idx) => (
        <MessageBubble key={idx} message={m} />
      ))}
      {loading && (
        <div style={{ ...baseStyles.bubble, ...baseStyles.agent, opacity: 0.9 }}>
          Thinking… planning your day trip and route…
        </div>
      )}
      {error && <div style={{ ...baseStyles.bubble, ...baseStyles.agent, color: '#ff8f8f' }}>{error}</div>}
    </div>
  );
}

function InputBar({ input, canSend, onChange, onSend }) {
  return (
    <div style={baseStyles.inputWrap}>
      <input
        style={baseStyles.input}
        value={input}
        onChange={onChange}
        placeholder="e.g. Visit 3 museums starting at 10am, back by 6pm"
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            onSend();
          }
        }}
      />
      <button style={{ ...baseStyles.send, opacity: canSend ? 1 : 0.5 }} onClick={onSend} disabled={!canSend}>
        Send
      </button>
    </div>
  );
}

function MapPane({ mapReady, mapRef }) {
  return (
    <div style={baseStyles.right}>
      <div ref={mapRef} style={{ width: '100%', height: '100%' }} />
      {!mapReady && (
        <div
          style={{
            position: 'absolute',
            inset: 0,
            display: 'grid',
            placeItems: 'center',
            background: 'rgba(15,15,15,0.7)',
            color: '#d8d8d8',
            fontSize: 13,
          }}
        >
          Loading Google Map…
        </div>
      )}
    </div>
  );
}

export default function App() {
  const [messages, setMessages] = useState([
    {
      role: 'assistant',
      text: "Hi! I'm Roamly, your AI travel planner. Where do you want to go today?",
    },
  ]);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [mapReady, setMapReady] = useState(false);
  const [intake, setIntake] = useState({
    origin: '',
    stops: [],
    start_time: '',
    end_time: '',
    duration_preference: '',
    intent: 'day_itinerary',
    active: false,
    awaiting: null,
  });

  const mapRef = useRef(null);
  const mapObj = useRef(null);
  const directionsServiceRef = useRef(null);
  const geocoderRef = useRef(null);
  const directionsRenderersRef = useRef([]);
  const altRenderersRef = useRef([]);
  const markersRef = useRef([]);
  const plansRef = useRef([]);
  const [altTramOptions, setAltTramOptions] = useState([]);
  const [selectedAltIndex, setSelectedAltIndex] = useState(0);

  const geminiKey = import.meta.env.VITE_GEMINI_API_KEY;
  const mapsKey = import.meta.env.VITE_MAPS_API_KEY;

  const canSend = useMemo(() => Boolean(input.trim()) && !loading, [input, loading]);

  useEffect(() => {
    let mounted = true;

    async function initMap() {
      if (!mapsKey || !mapRef.current) return;
      const loader = new Loader({ apiKey: mapsKey, version: 'weekly' });
      const google = await loader.load();
      if (!mounted) return;
      mapObj.current = new google.maps.Map(mapRef.current, {
        center: NEUTRAL_CENTER,
        zoom: 5,
        mapTypeId: google.maps.MapTypeId.HYBRID,
        mapTypeControl: false,
        styles: [
          { elementType: 'geometry', stylers: [{ color: '#1d1d1d' }] },
          { elementType: 'labels.text.fill', stylers: [{ color: '#8a8a8a' }] },
          { elementType: 'labels.text.stroke', stylers: [{ color: '#1d1d1d' }] },
        ],
      });
      directionsServiceRef.current = new google.maps.DirectionsService();
      geocoderRef.current = new google.maps.Geocoder();

      if (navigator.geolocation) {
        navigator.geolocation.getCurrentPosition(
          (pos) => {
            if (!mapObj.current) return;
            const coords = { lat: pos.coords.latitude, lng: pos.coords.longitude };
            mapObj.current.setCenter(coords);
            mapObj.current.setZoom(13);
          },
          () => {
            // keep neutral center if permission denied
          },
        );
      }

      setMapReady(true);
    }

    initMap().catch((e) => {
      setError(`Maps initialization failed: ${e.message}`);
    });

    return () => {
      mounted = false;
      markersRef.current.forEach((m) => m.setMap(null));
      markersRef.current = [];
    };
  }, [mapsKey]);

  const buildConversation = (nextUserText) => {
    const history = [{ role: 'user', parts: [{ text: SYSTEM_PROMPT }] }];
    messages.forEach((m) => {
      history.push({ role: m.role === 'assistant' ? 'model' : 'user', parts: [{ text: m.text }] });
      if (m.plan) {
        history.push({
          role: 'model',
          parts: [{ text: `Plan JSON:
${JSON.stringify(m.plan)}` }],
        });
      }
    });
    history.push({ role: 'user', parts: [{ text: nextUserText }] });
    return history;
  };

  const clearMarkers = () => {
    markersRef.current.forEach((m) => m.setMap(null));
    markersRef.current = [];
  };

  const clearRenderedRoute = () => {
    clearMarkers();
    directionsRenderersRef.current.forEach((renderer) => {
      if (renderer) {
        renderer.setMap(null);
        renderer.set('directions', null);
      }
    });
    directionsRenderersRef.current = [];
    altRenderersRef.current.forEach((r) => {
      if (r) {
        r.setMap(null);
        r.set('directions', null);
      }
    });
    altRenderersRef.current = [];
  };

  const drawNumberedMarkers = (google, positions) => {
    clearMarkers();
    positions.forEach((pos, idx) => {
      const marker = new google.maps.Marker({
        map: mapObj.current,
        position: pos.location,
        label: {
          text: String(idx + 1),
          color: '#fff',
          fontWeight: 'bold',
          fontSize: '13px',
        },
        title: pos.title,
      });
      markersRef.current.push(marker);
    });
  };

  const geocodePlace = async (place) => {
    const google = window.google;
    if (!google || !geocoderRef.current || !place) return null;
    try {
      console.log('[geocode] lookup', place);
      const res = await geocoderRef.current.geocode({ address: place });
      const loc = res?.results?.[0]?.geometry?.location;
      console.log('[geocode] result for', place, '=>', loc ? { lat: loc.lat(), lng: loc.lng() } : null);
      return loc || null;
    } catch (e) {
      console.log('geocode failed', e);
      return null;
    }
  };

  const recenterOnPlan = async (plan) => {
    const google = window.google;
    if (!google || !mapObj.current) return null;

    const targets = [
      plan?.origin,
      ...(plan?.stops || []).map((s) => s.address),
      ...(plan?.stops || []).map((s) => s.name),
    ].filter(Boolean);

    console.log('[recenterOnPlan] targets', targets);

    const found = [];
    for (const t of targets) {
      const loc = await geocodePlace(t);
      if (loc) found.push({ loc, title: t });
    }

    if (found.length === 0) return null;

    // Fit to all found points; fallback to first if only one.
    if (found.length === 1) {
      mapObj.current.setCenter(found[0].loc);
      mapObj.current.setZoom(13);
      return found[0].loc;
    }

    const bounds = new google.maps.LatLngBounds();
    found.forEach((f) => bounds.extend(f.loc));
    mapObj.current.fitBounds(bounds, 70);
    return found[0].loc;
  };

  const routePlan = async (plan) => {
    const google = window.google;
    if (!google || !directionsServiceRef.current || !mapObj.current) return null;

    clearRenderedRoute();
    setAltTramOptions([]);
    setSelectedAltIndex(0);

    console.log('routePlan called with plan:', plan);

    // Soft recenter before routing to avoid stale city view
    await recenterOnPlan(plan);

    const now = new Date();
    const initialDeparture = resolveStartDateTime({ start_time: plan.start_time, userText: plan.start_time, now });

    const locations = [plan.origin, ...plan.stops.map((s) => s.address)];
    console.log('locations:', locations);

    const legs = [];
    const localAltOptions = [];
    const routedStops = [];
    let currentDeparture = initialDeparture;
    for (let i = 0; i < locations.length - 1; i++) {
      const originLeg = locations[i];
      const destLeg = locations[i + 1];
      const transitOptions = currentDeparture ? { departureTime: currentDeparture } : undefined;
      const legRequestTransit = {
        origin: originLeg,
        destination: destLeg,
        travelMode: google.maps.TravelMode.TRANSIT,
        provideRouteAlternatives: true,
        transitOptions,
      };
      console.log('Leg', i+1, 'transit request:', legRequestTransit);
      let legResponse = null;
      let modeUsed = 'TRANSIT';
      try {
        legResponse = await directionsServiceRef.current.route(legRequestTransit);
        console.log('Leg', i+1, 'transit status:', legResponse.status, 'routes:', legResponse.routes?.length);
      } catch (err) {
        console.log('Leg', i+1, 'transit error');
      }

      if (!legResponse || !legResponse.routes?.[0]) {
        console.log('Leg', i+1, 'no transit route found; skipping (no driving fallback)');
        continue;
      }

      const allRoutes = (legResponse.routes || []).filter((r) => {
        const steps = r.legs?.[0]?.steps || [];
        return steps.some((s) => s.travel_mode === 'TRANSIT' && s.transit?.line?.vehicle?.type === 'TRAM');
      });

      const legRoute = allRoutes[0];
      const top3 = allRoutes.slice(0, 3);
      localAltOptions[i] = top3.map((route) => {
        const l = route.legs?.[0];
        const transitSteps = (l?.steps || []).filter((s) => s.travel_mode === 'TRANSIT');
        const lines = transitSteps.map((s) => s.transit?.line?.short_name || s.transit?.line?.name || '').filter(Boolean);
        const walkMinutes = (l?.steps || [])
          .filter((s) => s.travel_mode === 'WALKING')
          .reduce((acc, s) => acc + parseLegDuration(s), 0);
        return {
          durationText: l?.duration?.text || '',
          transfers: Math.max(transitSteps.length - 1, 0),
          lines: Array.from(new Set(lines)),
          walkMinutes,
          route,
        };
      });

      legRoute._modeUsed = modeUsed;
      legs.push(legRoute);
      routedStops.push(plan.stops[i]);
      if (legRoute.legs?.[0]?.departure_time?.value) {
        const departDate = new Date(legRoute.legs[0].departure_time.value);
        currentDeparture = departDate;
      }
      if (legRoute.legs?.[0]?.duration?.value) {
        const travelMinutes = Math.round(legRoute.legs[0].duration.value / 60);
        currentDeparture = addMinutes(currentDeparture, travelMinutes + (plan.stops[i]?.suggested_duration_minutes || 0));
      }
      const renderer = new google.maps.DirectionsRenderer({
        suppressMarkers: true,
        preserveViewport: false,
        polylineOptions: { strokeColor: '#66a3ff', strokeOpacity: 0.9, strokeWeight: 6 }
      });
      renderer.setMap(mapObj.current);
      renderer.setDirections(legResponse);
      directionsRenderersRef.current.push(renderer);
    }
    if (legs.length === 0) {
      // If no legs were drawn, still keep map centered on plan city
      await recenterOnPlan(plan);
      return null;
    }
    const bounds = new google.maps.LatLngBounds();
    legs.forEach((route) => {
      route.legs.forEach((leg) => {
        if (leg.start_location) bounds.extend(leg.start_location);
        if (leg.end_location) bounds.extend(leg.end_location);
      });
    });
    mapObj.current.fitBounds(bounds, 70);

    const positions = legs.map((route, idx) => ({
      location: route.legs[0]?.end_location,
      title: routedStops[idx]?.name || `Stop ${idx + 1}`,
    }));
    drawNumberedMarkers(google, positions);

    const timeline = [];
    let totalDurationMinutes = 0;
    let totalDistanceMeters = 0;
    let clock = initialDeparture;
    for (let i = 0; i < legs.length; i += 1) {
      const leg = legs[i].legs[0];
      const travelMin = parseLegDuration(leg);
      const arrivalDate = leg.arrival_time?.value ? new Date(leg.arrival_time.value) : addMinutes(clock, travelMin);
      const visitMinutes = routedStops[i]?.suggested_duration_minutes || 0;
      const departDate = addMinutes(arrivalDate, visitMinutes);
      const nextLeg = legs[i + 1]?.legs?.[0];
      const nextMode = nextLeg ? findTransitStep(nextLeg)?.travel_mode : null;

      totalDurationMinutes += travelMin + visitMinutes;
      totalDistanceMeters += leg.distance?.value || 0;

      timeline.push({
        stop: routedStops[i] || plan.stops[i],
        arrival: formatClock(arrivalDate),
        departure: formatClock(departDate),
        transportToNext:
          i < legs.length - 1 && nextMode
            ? {
                mode: nextMode,
                text: `${nextLeg?.duration?.text || 'unknown time'} to next stop`,
              }
            : null,
      });

      // advance clock for monotonicity
      clock = departDate;
    }
    const endTimeDate = resolveEndDateTime({ end_time: plan.end_time, startDate: initialDeparture, userText: plan.end_time, now });
    let infeasibleNote = null;
    if (endTimeDate) {
      const finalDeparture = timeline[timeline.length - 1]?.departure ? new Date(clock) : clock;
      const overrun = minutesBetween(endTimeDate, finalDeparture);
      if (overrun < 0) {
        // finished before end time
      } else if (overrun === 0) {
        infeasibleNote = 'Finishes exactly at your back-by time. Consider a small buffer for safety.';
      } else {
        infeasibleNote = `Exceeds back-by time by ${overrun} minutes. Suggest: start earlier, shorten visits, or drop a stop.`;
      }
    }
    const distanceKm = (totalDistanceMeters / 1000).toFixed(1);
    let noTransitLegs = 0;
    const transitLegs = legs
      .map((r, idx) => {
        const l = r.legs?.[0];
        const transitStep = findTransitStep(l);
        if (!transitStep) {
          noTransitLegs += 1;
          return null;
        }
        const line = transitStep?.transit?.line?.short_name || transitStep?.transit?.line?.name || '';
        const mode = transitStep?.transit?.line?.vehicle?.type || transitStep?.travel_mode || 'TRANSIT';
        return {
          from: l?.start_address || locations[idx],
          to: l?.end_address || locations[idx + 1],
          durationText: l?.duration?.text || '',
          distanceText: l?.distance?.text || '',
          mode,
          line,
        };
      })
      .filter(Boolean);

    if (noTransitLegs > 0) {
      plan.warnings = Array.isArray(plan.warnings) ? plan.warnings : [];
      plan.warnings.push('Some legs returned walking-only; no transit found for those segments. Try adjusting time or stops.');
    }

    return {
      timeline,
      totalText: `${totalDurationMinutes} mins, ${distanceKm} km`,
      legs: transitLegs,
      altOptions: localAltOptions,
      infeasibleNote,
    };
  };

  const renderAltRoute = (legIndex, optionIndex) => {
    const google = window.google;
    if (!google || !mapObj.current || !directionsServiceRef.current) return;
    const routes = altTramOptions?.[legIndex];
    if (!routes || !routes[optionIndex]) return;

    // Clear previous alt renderers for this leg
    altRenderersRef.current.forEach((r) => {
      if (r) {
        r.setMap(null);
        r.set('directions', null);
      }
    });
    altRenderersRef.current = [];

    const renderer = new google.maps.DirectionsRenderer({
      suppressMarkers: true,
      preserveViewport: true,
      polylineOptions: { strokeColor: '#ff8f00', strokeOpacity: 0.9, strokeWeight: 5 },
    });
    renderer.setMap(mapObj.current);
    renderer.setDirections({ routes: [routes[optionIndex].route] });
    altRenderersRef.current.push(renderer);
    setSelectedAltIndex(optionIndex);
  };

  const sendMessage = async () => {
    if (!canSend) return;
    if (!geminiKey) {
      setError('Missing VITE_GEMINI_API_KEY in env.');
      return;
    }
    if (!mapsKey) {
      setError('Missing VITE_MAPS_API_KEY in env.');
      return;
    }

    const userText = input.trim();
    setInput('');
    setError('');
    setMessages((prev) => [...prev, { role: 'user', text: userText }]);
    setLoading(true);

    try {
      let working = { ...intake };

      if (shouldRestartIntake(working, userText)) {
        working = extractTripFromText(userText);
        working.intent = inferIntent(userText, working);
      } else if (!working.active) {
        working = extractTripFromText(userText);
        working.intent = inferIntent(userText, working);
      } else if (working.awaiting) {
        working = applyAwaitingAnswer(working, userText);
      }

      working.intent = inferIntent(userText, working);

      // Apply defaults for back-by time and visit duration if still missing to reduce needless re-prompts.
      if (!working.end_time) working.end_time = '6 pm';
      if (!working.duration_preference) working.duration_preference = '60 mins each';

      if (working.intent === 'day_itinerary' && (!intake.active || intake.awaiting === null) && hasCoreRouteInfo(working) && (!working.start_time || !working.end_time || !working.duration_preference)) {
        setIntake({ ...working, active: true, awaiting: 'time_and_duration' });
        setMessages((prev) => [...prev, { role: 'assistant', text: questionForField('time_and_duration') }]);
        return;
      }

      // Auto-seed top stops if user asked for highlights/top spots and city is known
      if (!working.stops || working.stops.length === 0) {
        const cityGuess = guessCity(userText) || guessCity(working.origin || '');
        const wantsTop = /top|highlights|best|must\s*see|only\s*\d+/i.test(userText);
        if (cityGuess && wantsTop) {
          // Prefer explicit "only N" or "N spots" tokens; fall back to 3.
          const explicitCountMatch = userText.match(/\bonly\s+(\d{1,2})\b|\b(\d{1,2})\s+(spots?|places|stops?)\b/i);
          const targetCount = explicitCountMatch ? Number(explicitCountMatch[1] || explicitCountMatch[2]) : 3;
          const safeCount = Number.isFinite(targetCount) && targetCount > 0 ? targetCount : 3;
          working.stops = seedTopStops(cityGuess, safeCount);
          console.log('[auto-seed] city', cityGuess, 'count', safeCount, 'stops', working.stops);
          if (!working.origin) working.origin = `${cityGuess} city center`;
        }
      }

      const missing = nextMissingField(working);
      if (missing) {
        if (missing === 'origin') {
          // Try device geolocation fallback
          if (navigator.geolocation) {
            try {
              const pos = await new Promise((resolve, reject) => {
                navigator.geolocation.getCurrentPosition(resolve, reject, { maximumAge: 300000, timeout: 5000 });
              });
              const loc = `${pos.coords.latitude},${pos.coords.longitude}`;
              working.origin = loc;
            } catch (e) {
              // ignore; will ask user
            }
          }
        }
        const stillMissing = nextMissingField(working);
        if (stillMissing) {
          let q = questionForField(stillMissing);
          if (stillMissing === 'stops') {
            const city = guessCity(userText) || guessCity(working.origin || '');
            if (city) {
              q = `Want me to pick 3 historical highlights in ${city}? Or name your stops in order.`;
            }
          }
          setIntake({ ...working, active: true, awaiting: stillMissing });
          setMessages((prev) => [...prev, { role: 'assistant', text: q }]);
          return;
        }
      }

      if (working.intent === 'quick_route') {
        const plan = {
          origin: working.origin,
          start_time: 'now',
          end_time: '',
          max_walk_minutes: 0,
          stops: working.stops.map((s, i) => ({
            name: s,
            address: s,
            suggested_duration_minutes: 0,
            order: i + 1,
            reason: i === 0 ? 'Quick route mode from your prompt.' : '',
          })),
          summary: `Routing now from ${working.origin} to ${working.stops.join(' → ')}.`,
          warnings: ['Using defaults: depart now, no per-stop duration, no max walking constraint.'],
        };

        let routeMeta = null;
        let narrative = '';
        try {
          routeMeta = await routePlan(plan);
        if (routeMeta?.altOptions) setAltTramOptions(routeMeta.altOptions);
          if (routeMeta) {
            narrative = await generateRouteDescription(routeMeta, plan, geminiKey);
          }
        } catch (routeError) {
          plan.warnings = [...plan.warnings, 'No transit route found. Try different wording or a nearby landmark.'];
        }

        setIntake({
          origin: '',
          stops: [],
          start_time: '',
          end_time: '',
          duration_preference: '',
          intent: 'day_itinerary',
          active: false,
          awaiting: null,
        });
        const text = narrative ? `${plan.summary}\n\n${narrative}` : plan.summary;
        setMessages((prev) => [...prev, { role: 'assistant', text, plan, routeMeta }]);
        return;
      }

      const synthesizedPrompt = `Plan a day trip with these confirmed details:\norigin: ${working.origin}\nstops in exact order: ${working.stops.join(
        ' -> ',
      )}\nstart_time: ${working.start_time}\nend_time: ${working.end_time}\nvisit_duration_preference: ${defaultVisitDuration(working)}`;

      const conversation = buildConversation(synthesizedPrompt);
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemma-3-27b-it:generateContent?key=${geminiKey}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ contents: conversation, generationConfig: { temperature: 0.2 } }),
        },
      );

      if (!res.ok) {
        if (res.status === 429) {
          throw new Error('Gemini rate limit reached (429). Wait a minute, check quota/billing, or try a shorter prompt');
        }
        throw new Error(`Gemini request failed (${res.status})`);
      }

      const data = await res.json();
      const text = getGeminiText(data);
      const parsed = safeJsonParse(text);
      const plan = normalizePlan(parsed);

      if (plan) {
        if (!plan.end_time) plan.end_time = '6 pm';
        if (!plan.duration_preference) plan.duration_preference = '60 mins each';
        // Ensure per-stop durations have at least 60 mins if not provided.
        plan.stops = plan.stops.map((s, i) => ({
          ...s,
          suggested_duration_minutes: s.suggested_duration_minutes || 60,
          order: i + 1,
        }));
      }

      if (!plan) {
        // Fall back to guided prompt instead of hard failure.
        const missingList = summarizeMissing(working);
        const nextAsk = questionForField(nextMissingField(working)) || 'Could you share one missing detail?';
        const helper = missingList.length ? `Missing: ${missingList.join(', ')}` : '';
        setIntake({ ...working, active: true, awaiting: nextMissingField(working) });
        setMessages((prev) => [
          ...prev,
          {
            role: 'assistant',
            text: helper ? `${nextAsk}\n${helper}` : nextAsk,
          },
        ]);
        return;
      }

      let routeMeta = null;
      let narrative = '';
      try {
        routeMeta = await routePlan(plan);
        if (routeMeta?.altOptions) setAltTramOptions(routeMeta.altOptions);
        if (routeMeta) {
          narrative = await generateRouteDescription(routeMeta, plan, geminiKey);
        }
      } catch (routeError) {
        const msg = String(routeError?.message || '').toLowerCase();
        if (msg.includes('not found')) {
          plan.warnings = [...plan.warnings, 'A stop could not be found. Please clarify location details.'];
        } else {
          plan.warnings = [...plan.warnings, 'No transit route found. Try another time or allow walking options.'];
        }
      }

      plansRef.current.push(plan);
      setIntake({
        origin: '',
        stops: [],
        start_time: '',
        end_time: '',
        duration_preference: '',
        intent: 'day_itinerary',
        active: false,
        awaiting: null,
      });
      setMessages((prev) => [
        ...prev,
        {
          role: 'assistant',
          text: narrative ? `${plan.summary}\n\n${narrative}` : plan.summary,
          plan,
          routeMeta,
        },
      ]);
    } catch (e) {
      setMessages((prev) => [
        ...prev,
        {
          role: 'assistant',
          text: `Error: ${e.message}. Try again with specific stops and times.`,
        },
      ]);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div style={baseStyles.app}>
      <div style={baseStyles.left}>
        <Header />
        <MessagesList messages={messages} loading={loading} error={error} />
        <InputBar input={input} canSend={canSend} onChange={(e) => setInput(e.target.value)} onSend={sendMessage} />
      </div>
      <MapPane mapReady={mapReady} mapRef={mapRef} />
    </div>
  );
}
