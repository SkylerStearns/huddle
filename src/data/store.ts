import React, { useEffect, useRef, useState } from 'react';
import type { DB } from './types';
import { sampleDB } from './sample';
import { LIVE } from '../config';
import { call, getToken, load, SignInNeeded, Unreachable, signOut as clearSignIn } from './api';

// Two modes:
// - Demo: sample people, everything lives in this browser.
// - Live: data comes from the Apps Script back office, and each change is sent back to the sheet.
const DB_KEY = 'huddle-demo-db-v3'; // bump when the sample data's shape changes
const USER_KEY = 'lgc-demo-user';

function read<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}
function write(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage unavailable: demo still works for this visit */
  }
}

const emptyDB = (): DB => ({
  people: [], ministries: [], groups: [], assignments: [], moveRequests: [], seasons: [], candidates: [], steps: [],
  candidateSteps: [], nudges: [], questions: [], points: [], interviews: [], touchPoints: [], topics: [], coachNotes: [],
  handoffs: [], plans: [], planSteps: [], planAttachments: [], templates: [], pushes: [], rosterMessages: [], spaces: [],
});

// Tables the app may change. Must match WRITABLE in apps-script/Code.gs.
const WRITABLE = ['people', 'groups', 'assignments', 'moveRequests', 'candidates', 'candidateSteps', 'nudges', 'interviews',
  'touchPoints', 'topics', 'coachNotes', 'handoffs', 'planAttachments', 'pushes', 'rosterMessages'] as const;
type Changes = Record<string, { upsert: unknown[]; remove: string[] }>;

// What changed between two copies of the data, table by table, matched on id.
function diff(prev: DB, next: DB): Changes {
  const out: Changes = {};
  for (const t of WRITABLE) {
    const before = new Map((prev[t] as { id: string }[]).map(r => [r.id, JSON.stringify(r)]));
    const after = next[t] as { id: string }[];
    const upsert = after.filter(r => before.get(r.id) !== JSON.stringify(r));
    const ids = new Set(after.map(r => r.id));
    const remove = [...before.keys()].filter(id => !ids.has(id));
    if (upsert.length || remove.length) out[t] = { upsert, remove };
  }
  return out;
}

// Changes are sent to the sheet once typing pauses, not on every keystroke.
const SAVE_PAUSE_MS = 1200;
const RETRY_MS = 15_000;

export type Status = 'signed-out' | 'loading' | 'ready' | 'error';
export type Mutate = (draft: DB) => void;

export function useStore() {
  const [db, setDbState] = useState<DB>(() => (LIVE ? emptyDB() : read<DB>(DB_KEY) ?? sampleDB()));
  const dbRef = useRef(db);
  const setDb = (next: DB) => { dbRef.current = next; setDbState(next); };
  const [userId, setUserIdState] = useState<string>(() => (LIVE ? '' : read<string>(USER_KEY) ?? 'P-010'));
  const [status, setStatus] = useState<Status>(LIVE ? (getToken() ? 'loading' : 'signed-out') : 'ready');
  const [error, setError] = useState<string>('');
  const [guildId, setGuildId] = useState('');
  const [syncNote, setSyncNote] = useState<string>('');

  // What the sheet is known to hold. Unsaved edits are whatever differs between this and db.
  const savedRef = useRef(db);
  const timer = useRef<number | undefined>(undefined);
  const saving = useRef<Promise<void> | null>(null);
  const [unsaved, setUnsaved] = useState(false);

  // Send everything changed since the last good save. Only one save runs at a time, so the
  // sheet always gets changes in order.
  const flush = (closing = false): Promise<void> => {
    window.clearTimeout(timer.current);
    if (!LIVE) return Promise.resolve();
    if (saving.current) return saving.current.then(() => flush(closing));
    const sending = dbRef.current;
    const changes = diff(savedRef.current, sending);
    if (!Object.keys(changes).length) { setUnsaved(false); return Promise.resolve(); }
    const run = call('save', { changes }, closing)
      .then(() => {
        savedRef.current = sending;
        if (dbRef.current === sending) setUnsaved(false);
      })
      .catch(e => {
        if (e instanceof SignInNeeded) {
          // Keep the edits: they're sent once the person signs back in.
          setSyncNote('Please sign in again.');
          setStatus('signed-out');
        } else if (e instanceof Unreachable) {
          // Keep the edits on screen and try again shortly.
          setSyncNote('Not saved yet. Huddle will keep trying.');
          window.clearTimeout(timer.current);
          timer.current = window.setTimeout(() => flush(), RETRY_MS);
        } else {
          // The back office refused the change, so put the screen back to what the sheet says.
          setSyncNote(`Not saved: ${(e as Error).message}`);
          savedRef.current = dbRef.current; // drop the refused edits so they aren't sent again
          setUnsaved(false);
          load().then(r => { savedRef.current = r.db; setDb(r.db); }).catch(() => { /* next refresh will catch up */ });
        }
      })
      .finally(() => { saving.current = null; });
    saving.current = run;
    return run;
  };

  const refresh = async () => {
    if (!LIVE) return;
    setStatus('loading');
    try {
      await flush(); // send unsaved edits first so loading doesn't wipe them
      if (Object.keys(diff(savedRef.current, dbRef.current)).length) {
        // Still couldn't save them: keep what's on screen rather than lose it.
        if (getToken()) { setStatus('ready'); return; }
        throw new SignInNeeded('Please sign in.');
      }
      const r = await load();
      savedRef.current = r.db;
      setDb(r.db);
      setUserIdState(r.me);
      setGuildId(r.guildId);
      setStatus('ready');
    } catch (e) {
      if (e instanceof SignInNeeded) setStatus('signed-out');
      else { setError((e as Error).message); setStatus('error'); }
    }
  };
  useEffect(() => { if (LIVE && getToken()) refresh(); }, []);

  // Don't let a pending save get lost when the app is put away or closed.
  useEffect(() => {
    if (!LIVE) return;
    const away = () => { if (document.visibilityState === 'hidden') flush(true); };
    const leaving = (e: BeforeUnloadEvent) => {
      if (!Object.keys(diff(savedRef.current, dbRef.current)).length) return;
      flush(true);
      e.preventDefault();
    };
    document.addEventListener('visibilitychange', away);
    window.addEventListener('beforeunload', leaving);
    return () => { document.removeEventListener('visibilitychange', away); window.removeEventListener('beforeunload', leaving); };
  }, []);

  const update = (fn: Mutate) => {
    const prev = dbRef.current;
    const next: DB = JSON.parse(JSON.stringify(prev));
    fn(next);
    setDb(next);
    if (!LIVE) { write(DB_KEY, next); return; }
    setUnsaved(true);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => flush(), SAVE_PAUSE_MS);
  };
  const setUserId = (id: string) => {
    if (LIVE) return;
    setUserIdState(id);
    write(USER_KEY, id);
  };
  const reset = () => {
    if (LIVE) { refresh(); return; }
    const fresh = sampleDB();
    write(DB_KEY, fresh);
    setDb(fresh);
  };
  const signOut = () => {
    window.clearTimeout(timer.current);
    clearSignIn();
    setDb(emptyDB());
    savedRef.current = dbRef.current;
    setUnsaved(false);
    setUserIdState('');
    setStatus('signed-out');
  };
  return { db, update, flush, unsaved, userId, setUserId, reset, status, error, refresh, signOut, guildId, syncNote, clearSyncNote: () => setSyncNote('') };
}

export type Store = ReturnType<typeof useStore>;
export const StoreContext = React.createContext<Store>(null as unknown as Store);
export const useApp = (): Store => React.useContext(StoreContext);

let counter = 0;
export const uid = (prefix: string) => `${prefix}-${Date.now().toString(36)}${(counter++).toString(36)}`;
