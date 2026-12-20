// ---------------------------------------------------------------------
// Supabase client + a thin data layer for the Sanefi Rent App.
//
// 1. Supabase dashboard -> Project Settings -> API
// 2. Paste the Project URL and the *anon / publishable* key below.
//    (Never put the service_role key in browser code.)
//
// The rest of the app talks to `auth` and `db`. These keep the same call
// shapes the app already used (db.collection("x").where(...).get(),
// onSnapshot, doc().update(), batch ...) but everything below runs on
// Supabase Auth, Postgres (PostgREST) and Realtime.
// ---------------------------------------------------------------------
const SUPABASE_URL = "https://pwcmymokmvufessdtewy.supabase.co";
const SUPABASE_ANON_KEY = "sb_publishable_0XDrtFV-Dw5OwjEkoqLfhw_BRalV2K1";

const sb = supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

// ---------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------
function nowISO() { return new Date().toISOString(); }

// Columns stored as timestamptz. On read they are wrapped so existing
// code like `p.submittedAt.toDate()` keeps working.
const TIMESTAMP_COLUMNS = {
  tenants: ["createdAt"],
  payments: ["submittedAt", "paidAt"],
  deposits: ["createdAt", "refundedAt"],
  maintenanceRequests: ["submittedAt", "resolvedAt", "closedAt", "reopenedAt"],
  maintenanceComments: ["createdAt"],
  notifications: ["createdAt"],
  unparsedMessages: ["createdAt"]
};

class Ts {
  constructor(iso) { this._d = new Date(iso); }
  toDate() { return this._d; }
  toMillis() { return this._d.getTime(); }
  get seconds() { return Math.floor(this._d.getTime() / 1000); }
}

function fromRow(table, row) {
  if (!row) return row;
  const out = { ...row };
  (TIMESTAMP_COLUMNS[table] || []).forEach((c) => {
    if (out[c]) out[c] = new Ts(out[c]);
  });
  return out;
}

function toWire(v) {
  if (v instanceof Date) return v.toISOString();
  if (v instanceof Ts) return v.toDate().toISOString();
  return v;
}

function toRow(data) {
  const out = {};
  Object.keys(data || {}).forEach((k) => {
    if (data[k] !== undefined) out[k] = toWire(data[k]);
  });
  return out;
}

function uuid() {
  return (crypto.randomUUID && crypto.randomUUID()) ||
    "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
      const r = Math.random() * 16 | 0;
      return (c === "x" ? r : (r & 0x3 | 0x8)).toString(16);
    });
}

class DocSnap {
  constructor(table, id, row) {
    this.id = id;
    this.exists = !!row;
    this._data = row ? fromRow(table, row) : undefined;
  }
  data() { return this._data; }
}

class QuerySnap {
  constructor(table, rows) {
    this.docs = rows.map((r) => new DocSnap(table, r.id, r));
    this.size = this.docs.length;
    this.empty = this.docs.length === 0;
  }
  forEach(fn) { this.docs.forEach(fn); }
}

// Live listeners per table, so our own writes refresh the UI instantly
// (Realtime then keeps other devices in sync).
const liveListeners = {};
function pokeListeners(table) {
  (liveListeners[table] || []).forEach((fn) => fn());
}

// ---------------------------------------------------------------------
// Query builder
// ---------------------------------------------------------------------
class Query {
  constructor(table, base) {
    this.table = table;
    this.filters = base ? base.slice() : [];
    this.orders = [];
    this.max = null;
  }
  where(field, op, value) {
    const q = this._clone();
    q.filters.push({ field, op, value });
    return q;
  }
  orderBy(field, dir) {
    const q = this._clone();
    q.orders.push({ field, ascending: dir !== "desc" });
    return q;
  }
  limit(n) {
    const q = this._clone();
    q.max = n;
    return q;
  }
  _clone() {
    const q = new Query(this.table, this.filters);
    q.orders = this.orders.slice();
    q.max = this.max;
    return q;
  }
  _build() {
    let req = sb.from(this.table).select("*");
    this.filters.forEach(({ field, op, value }) => {
      const v = toWire(value);
      switch (op) {
        case "==": req = v === null ? req.is(field, null) : req.eq(field, v); break;
        case "!=": req = req.neq(field, v); break;
        case "<": req = req.lt(field, v); break;
        case "<=": req = req.lte(field, v); break;
        case ">": req = req.gt(field, v); break;
        case ">=": req = req.gte(field, v); break;
        case "in": req = req.in(field, v.map(toWire)); break;
        default: throw new Error("Unsupported filter: " + op);
      }
    });
    this.orders.forEach((o) => {
      req = req.order(o.field, { ascending: o.ascending, nullsFirst: false });
    });
    if (this.max) req = req.limit(this.max);
    return req;
  }
  async get() {
    const { data, error } = await this._build();
    if (error) throw error;
    return new QuerySnap(this.table, data || []);
  }
  onSnapshot(onNext, onError) {
    let active = true;
    let timer = null;
    const run = async () => {
      try {
        const snap = await this.get();
        if (active) onNext(snap);
      } catch (err) {
        if (active && onError) onError(err);
      }
    };
    const schedule = () => {
      clearTimeout(timer);
      timer = setTimeout(run, 120);
    };

    run();
    (liveListeners[this.table] = liveListeners[this.table] || []).push(schedule);

    const channel = sb.channel("rt-" + this.table + "-" + uuid())
      .on("postgres_changes", { event: "*", schema: "public", table: this.table }, schedule)
      .subscribe();

    return () => {
      active = false;
      clearTimeout(timer);
      liveListeners[this.table] = (liveListeners[this.table] || []).filter((f) => f !== schedule);
      sb.removeChannel(channel);
    };
  }
}

// ---------------------------------------------------------------------
// Collections and documents
// ---------------------------------------------------------------------
class CollectionRef extends Query {
  // `scope` is used for sub-collections (maintenance comments) so they
  // are filtered/stamped with their parent id automatically.
  constructor(table, scope) {
    super(table, scope ? [{ field: scope.column, op: "==", value: scope.id }] : []);
    this.scope = scope || null;
  }
  doc(id) { return new DocRef(this.table, id || uuid(), this.scope); }
  // add() is a plain INSERT (not an upsert), so Row Level Security only
  // needs an INSERT policy for tenants submitting their own rows.
  async add(data) {
    const ref = this.doc();
    const { error } = await sb.from(this.table).insert({ ...ref._row(data), id: ref.id });
    if (error) throw error;
    pokeListeners(this.table);
    return ref;
  }
}

class DocRef {
  constructor(table, id, scope) {
    this.table = table;
    this.id = id;
    this.scope = scope || null;
  }
  // db.collection("maintenanceRequests").doc(id).collection("comments")
  collection(sub) {
    if (this.table === "maintenanceRequests" && sub === "comments") {
      return new CollectionRef("maintenanceComments", { column: "requestId", id: this.id });
    }
    throw new Error("Unknown sub-collection: " + sub);
  }
  async get() {
    const { data, error } = await sb.from(this.table).select("*").eq("id", this.id).maybeSingle();
    if (error) throw error;
    return new DocSnap(this.table, this.id, data);
  }
  _row(data) {
    const row = toRow(data);
    if (this.scope) row[this.scope.column] = this.scope.id;
    return row;
  }
  async set(data) {
    const { error } = await sb.from(this.table).upsert({ ...this._row(data), id: this.id });
    if (error) throw error;
    pokeListeners(this.table);
  }
  async update(data) {
    const { error } = await sb.from(this.table).update(this._row(data)).eq("id", this.id);
    if (error) throw error;
    pokeListeners(this.table);
  }
  async delete() {
    const { error } = await sb.from(this.table).delete().eq("id", this.id);
    if (error) throw error;
    pokeListeners(this.table);
  }
}

// Batches: upserts/updates are grouped per table and sent together.
// (Postgres doesn't give the browser multi-table transactions; anything
// that must be all-or-nothing is done in an SQL function instead.)
class Batch {
  constructor() { this.ops = []; }
  set(ref, data) { this.ops.push({ type: "set", ref, data }); return this; }
  update(ref, data) { this.ops.push({ type: "update", ref, data }); return this; }
  delete(ref) { this.ops.push({ type: "delete", ref }); return this; }
  async commit() {
    const upserts = {};
    const others = [];
    this.ops.forEach((op) => {
      if (op.type === "set") {
        (upserts[op.ref.table] = upserts[op.ref.table] || []).push({ ...op.ref._row(op.data), id: op.ref.id });
      } else others.push(op);
    });
    for (const table of Object.keys(upserts)) {
      const { error } = await sb.from(table).upsert(upserts[table]);
      if (error) throw error;
      pokeListeners(table);
    }
    for (const op of others) {
      if (op.type === "update") await op.ref.update(op.data);
      else await op.ref.delete();
    }
  }
}

const db = {
  collection: (name) => new CollectionRef(name),
  // db.doc("settings/commission")
  doc: (path) => {
    const [table, id] = path.split("/");
    return new DocRef(table, id);
  },
  batch: () => new Batch(),
  rpc: (fn, args) => sb.rpc(fn, args)
};

// ---------------------------------------------------------------------
// Auth
// ---------------------------------------------------------------------
function wrapUser(u) {
  return u ? { uid: u.id, id: u.id, email: u.email } : null;
}

const auth = {
  currentUser: null,
  _listeners: [],
  _lastUid: undefined,

  onAuthStateChanged(cb) {
    this._listeners.push(cb);
    // Fire once with the restored session, like the old SDK did.
    sb.auth.getSession().then(({ data }) => {
      const user = wrapUser(data.session && data.session.user);
      auth.currentUser = user;
      auth._lastUid = user ? user.uid : null;
      cb(user);
    });
    return () => { auth._listeners = auth._listeners.filter((f) => f !== cb); };
  },

  async signInWithEmailAndPassword(email, password) {
    const { data, error } = await sb.auth.signInWithPassword({ email, password });
    if (error) throw error;
    return { user: wrapUser(data.user) };
  },

  async createUserWithEmailAndPassword(email, password) {
    const { data, error } = await sb.auth.signUp({ email, password });
    if (error) throw error;
    if (!data.session) {
      // Happens when "Confirm email" is switched on in Supabase Auth settings.
      throw new Error("Please confirm your email address, then log in. (Or turn off \"Confirm email\" in Supabase Auth settings for instant sign-up.)");
    }
    return { user: wrapUser(data.user) };
  },

  async signOut() {
    const { error } = await sb.auth.signOut();
    if (error) throw error;
  }
};

// Keep currentUser fresh and notify page listeners only when the signed-in
// user actually changes (Supabase re-fires SIGNED_IN on tab refocus).
sb.auth.onAuthStateChange((event, session) => {
  const user = wrapUser(session && session.user);
  auth.currentUser = user;
  const uid = user ? user.uid : null;
  if (auth._lastUid === undefined || uid === auth._lastUid) return;
  auth._lastUid = uid;
  // setTimeout: never await Supabase calls inside this callback directly.
  setTimeout(() => auth._listeners.forEach((fn) => fn(user)), 0);
});

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("sw.js").catch(console.error);
  });
}
