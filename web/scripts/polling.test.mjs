import ts from "typescript";

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const web = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
function moduleFor(name, globals = {}) {
  const output = ts.transpileModule(fs.readFileSync(path.join(web, "src/lib", name + ".ts"), "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const exports = {};
  vm.runInNewContext(output, { exports, ...globals });
  return exports;
}
function setup(hidden = false) {
  let sequence = 0;
  const timers = new Map();
  const listeners = new Set();
  const document = {
    visibilityState: hidden ? "hidden" : "visible",
    addEventListener: (_, callback) => listeners.add(callback),
    removeEventListener: (_, callback) => listeners.delete(callback),
  };
  const { setVisibleInterval, loadWithDeadline } = moduleFor("polling", {
    AbortController,
    document,
    setTimeout: (callback, delay) => {
      const id = ++sequence;
      timers.set(id, { callback, delay });
      return id;
    },
    clearTimeout: (id) => timers.delete(id),
  });
  return {
    setVisibleInterval,
    loadWithDeadline,
    timers,
    listeners,
    visibility(hidden) {
      document.visibilityState = hidden ? "hidden" : "visible";
      for (const callback of listeners) callback();
    },
    tick(delay) {
      for (const [id, timer] of [...timers]) {
        if (delay !== undefined && timer.delay !== delay) continue;
        timers.delete(id);
        timer.callback();
      }
    },
  };
}
async function settle() {
  await new Promise((resolve) => setImmediate(resolve));
}
test("hidden tabs make no scheduled requests; returning refreshes immediately and cleanup stops work", async () => {
  const s = setup(true);
  let calls = 0;
  const stop = s.setVisibleInterval(() => {
    calls++;
  }, 5000);
  s.tick();
  await settle();
  assert.equal(calls, 0);
  assert.equal(s.timers.size, 0);
  s.visibility(false);
  await settle();
  assert.equal(calls, 1);
  assert.equal(s.timers.size, 1);
  s.visibility(true);
  assert.equal(s.timers.size, 0);
  s.visibility(false);
  await settle();
  assert.equal(calls, 2);
  stop();
  s.tick();
  s.visibility(false);
  await settle();
  assert.equal(calls, 2);
  assert.equal(s.listeners.size, 0);
  assert.equal(s.timers.size, 0);
});
test("a slow poll cannot overlap on timer or visibility changes; dispose while running cannot revive it", async () => {
  const s = setup();
  let calls = 0;
  let release;
  const stop = s.setVisibleInterval(() => {
    calls++;
    return new Promise((resolve) => {
      release = resolve;
    });
  }, 2000);
  s.tick();
  assert.equal(calls, 1);
  s.visibility(true);
  s.visibility(false);
  s.tick();
  assert.equal(calls, 1);
  release();
  await settle();
  assert.equal(s.timers.size, 1);
  s.tick();
  assert.equal(calls, 2);
  stop();
  release();
  await settle();
  assert.equal(s.timers.size, 0);
});
test("a failed background refresh retries on the next interval", async () => {
  const s = setup();
  let calls = 0;
  const stop = s.setVisibleInterval(async () => {
    if (++calls === 1) throw Error("temporary");
  }, 1000);
  s.tick();
  await settle();
  assert.equal(s.timers.size, 1);
  s.tick();
  await settle();
  assert.equal(calls, 2);
  stop();
});

test("independent loaders share pending requests without blocking one another", async () => {
  const { createNonOverlappingLoader } = moduleFor("polling");
  let trafficCalls = 0;
  let hostCalls = 0;
  let finishTraffic;
  let finishHosts;
  const traffic = createNonOverlappingLoader(() => {
    trafficCalls++;
    return new Promise((resolve) => {
      finishTraffic = resolve;
    });
  });
  const hosts = createNonOverlappingLoader(() => {
    hostCalls++;
    return new Promise((resolve) => {
      finishHosts = resolve;
    });
  });
  const currentTraffic = traffic();
  const currentHosts = hosts();
  assert.equal(traffic(), currentTraffic);
  assert.equal(hosts(), currentHosts);
  await settle();
  finishTraffic();
  await currentTraffic;
  const nextTraffic = traffic();
  await settle();
  assert.equal(trafficCalls, 2);
  assert.equal(hosts(), currentHosts);
  assert.equal(hostCalls, 1);
  finishTraffic();
  finishHosts();
  await Promise.all([nextTraffic, currentHosts]);
});

test("a rejected load releases its own pending request", async () => {
  const { createNonOverlappingLoader } = moduleFor("polling");
  let calls = 0;
  const load = createNonOverlappingLoader(() => {
    calls++;
    if (calls === 1) throw new Error("synchronous failure");
    if (calls === 2) return Promise.reject(new Error("asynchronous failure"));
    return Promise.resolve();
  });
  await assert.rejects(load(), /synchronous failure/);
  await assert.rejects(load(), /asynchronous failure/);
  await load();
  assert.equal(calls, 3);
});

test("a timed-out read aborts, releases its loader and ignores a late result", async () => {
  let timerId = 0;
  const timers = new Map();
  const { createNonOverlappingLoader, loadWithDeadline } = moduleFor("polling", {
    AbortController,
    setTimeout(callback) {
      const id = ++timerId;
      timers.set(id, callback);
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
  });
  let calls = 0;
  let firstSignal;
  let finishLate;
  const results = [];
  let failures = 0;
  const load = createNonOverlappingLoader(async () => {
    try {
      const result = await loadWithDeadline((signal) => {
        calls++;
        if (calls === 1) {
          firstSignal = signal;
          return new Promise((resolve) => {
            finishLate = resolve;
          });
        }
        return Promise.resolve("fresh");
      }, 30_000);
      results.push(result);
    } catch {
      failures++;
    }
  });
  const pending = load();
  await settle();
  assert.equal(load(), pending);
  assert.equal(calls, 1);
  assert.equal(firstSignal.aborted, false);
  assert.equal(timers.size, 1);
  for (const callback of [...timers.values()]) callback();
  await pending;
  assert.equal(firstSignal.aborted, true);
  assert.equal(failures, 1);
  await load();
  finishLate("old");
  await settle();
  assert.equal(calls, 2);
  assert.deepEqual(results, ["fresh"]);
  assert.equal(timers.size, 0);
});

test("cancelling a superseded read aborts and clears its deadline", async () => {
  let timerId = 0;
  const timers = new Map();
  const { loadWithDeadline } = moduleFor("polling", {
    AbortController,
    setTimeout(callback) {
      const id = ++timerId;
      timers.set(id, callback);
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
  });
  const parent = new AbortController();
  let requestSignal;
  const request = loadWithDeadline(
    (signal) => {
      requestSignal = signal;
      return new Promise(() => {
        // Model a network layer that never settles.
      });
    },
    30_000,
    parent.signal,
  );
  await settle();
  assert.equal(requestSignal.aborted, false);
  assert.equal(timers.size, 1);
  parent.abort();
  await assert.rejects(request, { name: "AbortError" });
  assert.equal(requestSignal.aborted, true);
  assert.equal(timers.size, 0);

  let calls = 0;
  await assert.rejects(
    loadWithDeadline(
      () => {
        calls++;
        return Promise.resolve();
      },
      30_000,
      parent.signal,
    ),
    { name: "AbortError" },
  );
  assert.equal(calls, 0);
  assert.equal(timers.size, 0);
});

test("conversation polling drains the tail after a turn ends and stops at the last page", () => {
  const { conversationPollDelay } = moduleFor("polling");
  assert.equal(conversationPollDelay(0, { cursor: 1000, running: false, hasMore: true }, "loaded"), 0);
  assert.equal(conversationPollDelay(1000, { cursor: 1001, running: false, hasMore: false }, "loaded"), null);
  assert.equal(conversationPollDelay(1001, { cursor: 1001, running: true, hasMore: false }, "loaded"), 1000);
  assert.equal(conversationPollDelay(1001, { cursor: 1001, running: false, hasMore: true }, "loaded"), null);
});

test("a failed initial history load paces every replay page even after the turn ends", () => {
  const { conversationPollDelay } = moduleFor("polling");
  assert.equal(conversationPollDelay(0, { cursor: 1000, running: true, hasMore: true }, "failed"), 1000);
  assert.equal(conversationPollDelay(1000, { cursor: 2000, running: false, hasMore: true }, "failed"), 1000);
  assert.equal(conversationPollDelay(2000, { cursor: 2001, running: false, hasMore: false }, "failed"), null);
});

// Drive the hook with queued HTTP responses and the real visibility poller.
function sideHookHarness(...responses) {
  const paths = [];
  const signals = [];
  const polling = setup();
  const streams = new Map();
  const api = {
    http(path, init) {
      paths.push(`${init.method} ${path}`);
      signals.push(init.signal);
      assert.ok(responses.length, `unexpected request ${path}`);
      return responses.shift();
    },
    openSSE(path) {
      const stream = new EventTarget();
      streams.set(path, stream);
      return Object.assign(stream, { close: () => streams.delete(path) });
    },
  };
  const slots = [];
  let cursor = 0;
  let effects = [];
  const same = (a, b) => a && a.length === b.length && a.every((value, i) => Object.is(value, b[i]));
  const react = {
    useState(initial) {
      slots[cursor] ??= { value: initial };
      const slot = slots[cursor++];
      return [
        slot.value,
        (value) => {
          slot.value = typeof value === "function" ? value(slot.value) : value;
        },
      ];
    },
    useRef(current) {
      slots[cursor] ??= { current };
      return slots[cursor++];
    },
    useCallback(fn, deps) {
      const i = cursor++;
      if (!same(slots[i]?.deps, deps)) slots[i] = { fn, deps };
      return slots[i].fn;
    },
    useEffect(fn, deps) {
      const i = cursor++;
      if (!same(slots[i]?.deps, deps)) {
        effects.push(() => {
          slots[i]?.cleanup?.();
          slots[i] = { deps, cleanup: fn() };
        });
      }
    },
  };
  const imports = {
    react,
    sonner: { toast: { error: assert.fail } },
    "@/i18n": { t: (key) => key },
    "@/lib/api": api,
    "@/lib/polling": polling,
    "@/lib/side-questions": moduleFor("side-questions", { require: () => api }),
  };
  const { useSideQuestions: runHook } = moduleFor("../hooks/use-side-questions", { require: (key) => imports[key] });
  function render(parent = "/api/conversations/1") {
    cursor = 0;
    effects = [];
    const result = runHook(parent);
    for (const effect of effects) effect();
    return result;
  }
  async function open() {
    render();
    await settle();
    render().setOpen(true);
    render();
    await settle();
    return render();
  }
  return { render, open, polling, paths, streams, signals, api };
}

const exchange = { id: "old", ordinal: 1, sequence: 1, status: "completed" };
const empty = { items: [], snapshot: null, next_cursor: 0 };
const oldPage = { items: [exchange], snapshot: { captured_at: "old" }, next_cursor: 0 };

test("only panel opens and paging mark explicit access, including after a parent switch", async () => {
  const { render, polling, paths } = sideHookHarness(empty, empty, empty, empty, empty);
  render().setOpen(true);
  assert.equal(polling.listeners.size, 0);
  const panel = render("/api/conversations/2");
  await settle();
  polling.tick(2000);
  await settle();
  await panel.load(7);
  assert.deepEqual(paths, [
    "GET /conversations/1/side-questions?before=0",
    "GET /conversations/2/side-questions?before=0",
    "GET /conversations/2/side-questions?before=0&access=1",
    "GET /conversations/2/side-questions?before=0",
    "GET /conversations/2/side-questions?before=7&access=1",
  ]);
});

const historyPage = (high, next) => ({
  items: Array.from({ length: 20 }, (_, i) => ({ ...exchange, ordinal: high - i, id: String(high - i) })),
  next_cursor: next,
});

test("resuming a tab replaces expired pages and cursor but ordinary polls keep loaded history", async () => {
  const { open, render, polling, paths } = sideHookHarness(
    empty,
    historyPage(40, 21),
    historyPage(20, 0),
    historyPage(40, 21),
    historyPage(61, 42),
    { items: [{ ...exchange, ordinal: 41, id: "41" }], next_cursor: 0 },
  );
  const panel = await open();
  await panel.load(21);
  polling.tick(2000);
  await settle();
  assert.equal(render().items.length, 40);
  assert.equal(render().nextCursor, 0);
  polling.visibility(true);
  polling.visibility(false);
  await settle();
  const resumed = render();
  assert.equal(paths.at(-1), "GET /conversations/1/side-questions?before=0");
  assert.equal(resumed.items.length, 20);
  assert.equal(resumed.items[0].id, "42");
  assert.equal(resumed.nextCursor, 42);
  await resumed.load(resumed.nextCursor);
  assert.equal(paths.at(-1), "GET /conversations/1/side-questions?before=42&access=1");
  assert.equal(render().items.length, 21);
  assert.equal(render().items[0].id, "41");
  assert.equal(render().nextCursor, 0);
});

test("an accepted question preserves an earlier page already in flight", async () => {
  const earlier = Promise.withResolvers();
  const { open, render } = sideHookHarness(
    empty,
    historyPage(40, 21),
    earlier.promise,
    { ...exchange, id: "41", ordinal: 41 },
    historyPage(41, 22),
  );
  const panel = await open();
  const paging = panel.load(21);
  await settle();
  await panel.ask("question");
  await settle();
  earlier.resolve(historyPage(20, 0));
  await paging;
  const current = render();
  assert.equal(current.items.length, 41);
  assert.equal(current.items[0].id, "1");
  assert.equal(current.items.at(-1).id, "41");
  assert.equal(current.nextCursor, 0);
});

test("a newer poll supersedes a slow POST refresh without dropping earlier pages", async () => {
  const refresh = Promise.withResolvers();
  const earlier = Promise.withResolvers();
  const { open, render, polling } = sideHookHarness(
    empty,
    historyPage(40, 21),
    { ...exchange, id: "41", ordinal: 41 },
    refresh.promise,
    earlier.promise,
    { ...historyPage(42, 23), snapshot: { captured_at: "latest" } },
  );
  const panel = await open();
  await panel.ask("question");
  const paging = panel.load(21);
  polling.tick(2000);
  await settle();
  earlier.resolve({ ...historyPage(20, 0), snapshot: { captured_at: "older" } });
  await paging;
  refresh.resolve(historyPage(41, 22));
  await settle();
  const current = render();
  assert.equal(current.items.length, 42);
  assert.equal(current.items[0].id, "1");
  assert.equal(current.items.at(-1).id, "42");
  assert.equal(current.nextCursor, 0);
  assert.equal(current.snapshot.captured_at, "latest");
});

test("empty history clears expired items and ignores a late page", async () => {
  const older = Promise.withResolvers();
  const first = { ...oldPage, next_cursor: 7 };
  const { open, render } = sideHookHarness(first, first, older.promise, empty);
  const panel = await open();
  const page = panel.load(7);
  await panel.load();
  older.resolve(oldPage);
  await page;
  const current = render();
  assert.equal(current.items.length, 0);
  assert.equal(current.snapshot, null);
  assert.equal(current.nextCursor, 0);
});

test("a replacement page preserves newer stream state and removes absent IDs", async () => {
  const running = { ...exchange, id: "sse", ordinal: 2, status: "running" };
  const page = { items: [running, exchange], next_cursor: 0 };
  const { open, render, streams } = sideHookHarness(empty, page, { items: [running], next_cursor: 0 });
  const panel = await open();
  assert.deepEqual(
    Array.from(panel.items, (item) => item.id),
    ["old", "sse"],
  );
  const data = JSON.stringify({ ...running, sequence: 5, status: "completed" });
  streams.get("/api/side-questions/sse/events").dispatchEvent(new MessageEvent("snapshot", { data }));
  await panel.load();
  const { items } = render();
  assert.equal(items.length, 1);
  assert.equal(items[0].id, "sse");
  assert.equal(items[0].sequence, 5);
  assert.equal(items[0].status, "completed");
});

test("an older GET cannot erase an accepted POST before its refresh settles", async () => {
  const older = Promise.withResolvers();
  const fresh = Promise.withResolvers();
  const item = { ...exchange, id: "accepted", status: "running" };
  const { open, render } = sideHookHarness(empty, empty, older.promise, item, fresh.promise);
  // Finish the panel-open effect first so only POST can invalidate the GET.
  const panel = await open();
  const slow = panel.load();
  await settle();
  await panel.ask("race");
  older.resolve(empty);
  await slow;
  assert.equal(render().running?.id, "accepted");
  fresh.resolve({ items: [{ ...item, sequence: 2, status: "completed" }], next_cursor: 0 });
  await settle();
  assert.equal(render().items[0].status, "completed");
});

test("an empty poll during POST does not strand the panel in its busy state", async () => {
  const post = Promise.withResolvers();
  const { open, render } = sideHookHarness(oldPage, oldPage, post.promise, empty, oldPage);
  const panel = await open();
  const asking = panel.ask("question");
  await panel.load();
  assert.equal(render().busy, true);
  post.resolve(exchange);
  await asking;
  await settle();
  assert.equal(render().busy, false);
  assert.equal(render().items.length, 1);
});

test("POST before the opening GET replaces stale history even on a paginated refresh", async () => {
  const opening = Promise.withResolvers();
  const item = { ...exchange, id: "fresh", ordinal: 42 };
  const first = { items: [item], next_cursor: 42 };
  const { open, render } = sideHookHarness(oldPage, opening.promise, item, first);
  const panel = await open();
  await panel.ask("question");
  await settle();
  assert.deepEqual(
    Array.from(render().items, (entry) => entry.id),
    ["fresh"],
  );
  opening.resolve(oldPage);
  await settle();
  assert.deepEqual(
    Array.from(render().items, (entry) => entry.id),
    ["fresh"],
  );
  assert.equal(render().nextCursor, 42);
});

test("a stale preload failure cannot override a successful panel open", async () => {
  const preload = Promise.withResolvers();
  const { open, render } = sideHookHarness(preload.promise, oldPage);
  await open();
  assert.equal(render().loading, false);
  preload.reject(new Error("late failure"));
  await settle();
  assert.equal(render().error, "");
  assert.equal(render().loading, false);
  assert.equal(render().items[0].id, "old");
});

test("clear during preload drains loading and invalidates a poll from before DELETE completed", async () => {
  const preload = Promise.withResolvers();
  const deletion = Promise.withResolvers();
  const poll = Promise.withResolvers();
  const fresh = Promise.withResolvers();
  const { render } = sideHookHarness(preload.promise, deletion.promise, poll.promise, fresh.promise);
  const panel = render();
  await settle();
  const clearing = panel.clear();
  const stale = panel.load();
  deletion.resolve({});
  await clearing;
  poll.resolve(oldPage);
  await stale;
  preload.reject(new Error("late failure"));
  await settle();
  assert.equal(render().loading, false);
  assert.equal(render().items.length, 0);
  fresh.resolve(empty);
  await settle();
  assert.equal(render().error, "");
});

test("a duplicate page response cannot rewind the cursor after loading the last page", async () => {
  const duplicate = Promise.withResolvers();
  const { open, render } = sideHookHarness(
    empty,
    historyPage(60, 41),
    duplicate.promise,
    historyPage(40, 21),
    historyPage(20, 0),
  );
  const panel = await open();
  const delayed = panel.load(41);
  await panel.load(41);
  await render().load(21);
  duplicate.resolve(historyPage(40, 21));
  await delayed;
  assert.equal(render().items.length, 60);
  assert.equal(render().nextCursor, 0);
});

test("a stalled history poll times out, retries, and cannot restore expired results", async () => {
  const stalled = Promise.withResolvers();
  const { open, render, polling, signals } = sideHookHarness(oldPage, oldPage, stalled.promise, empty);
  await open();
  polling.tick(2000);
  await settle();
  const signal = signals.at(-1);
  polling.tick(30_000);
  await settle();
  assert.match(render().error, /timed out/i);
  assert.equal(signal.aborted, true);
  assert.equal(render().items.length, 1);
  polling.tick(2000);
  await settle();
  assert.equal(render().error, "");
  assert.equal(render().items.length, 0);
  stalled.resolve(oldPage);
  await settle();
  assert.equal(render().items.length, 0);
});

test("a failed poll cannot suppress a successful panel refresh already in flight", async () => {
  const opening = Promise.withResolvers();
  const poll = Promise.withResolvers();
  const { open, render, polling } = sideHookHarness(oldPage, opening.promise, poll.promise);
  await open();
  polling.tick(2000);
  await settle();
  poll.reject(new Error("poll failed"));
  await settle();
  assert.equal(render().error, "poll failed");
  opening.resolve(empty);
  await settle();
  assert.equal(render().items.length, 0);
  assert.equal(render().snapshot, null);
  assert.equal(render().error, "");
});

test("reopening a panel preserves earlier pages when the first page still overlaps", async () => {
  const { open, render } = sideHookHarness(empty, historyPage(40, 21), historyPage(20, 0), historyPage(41, 22));
  const panel = await open();
  await panel.load(21);
  render().setOpen(false);
  render();
  render().setOpen(true);
  render();
  await settle();
  assert.equal(render().items.length, 41);
  assert.equal(render().items[0].id, "1");
  assert.equal(render().nextCursor, 0);
});

test("a closed panel retries transient stream failures but retires a missing request", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const running = { ...exchange, status: "running" };
  const late = Promise.withResolvers();
  const { render, api } = sideHookHarness(
    { ...oldPage, items: [running], next_cursor: 7 },
    late.promise,
    historyPage(41, 22),
  );
  const calls = [];
  const { SSEStream } = moduleFor("sse", {
    AbortController,
    Event,
    EventTarget,
    setTimeout,
    clearTimeout,
    fetch: async (path) => {
      calls.push(path);
      return new Response(null, { status: calls.length === 1 ? 503 : 404 });
    },
  });
  api.openSSE = (path) => new SSEStream(path, () => null, assert.fail);
  render();
  await settle();
  const panel = render();
  assert.equal(panel.open, false);
  const stale = panel.load();
  await settle();
  assert.equal(render().running?.id, "old");
  t.mock.timers.tick(3000);
  await settle();
  late.resolve({ ...oldPage, items: [running] });
  await stale;
  t.mock.timers.tick(3000);
  await settle();
  assert.deepEqual(calls, ["/api/side-questions/old/events", "/api/side-questions/old/events"]);
  const current = render();
  assert.equal(current.running, undefined);
  assert.equal(current.items.length, 0);
  assert.equal(current.snapshot, null);
  assert.equal(current.nextCursor, 0);
  current.setOpen(true);
  render();
  await settle();
  assert.equal(render().items[0].id, "22");
  assert.equal(render().nextCursor, 22);
});

for (const event of ["snapshot", "cleared", "notfound"]) {
  test(`a stale ${event} event cannot change replacement history before effect cleanup`, async () => {
    const running = { ...exchange, status: "running" };
    const { open, render, streams } = sideHookHarness(empty, { items: [running] }, historyPage(41, 22));
    const panel = await open();
    const stream = streams.get("/api/side-questions/old/events");
    await panel.load();
    stream.dispatchEvent(new MessageEvent(event, { data: JSON.stringify(running) }));
    const current = render();
    assert.equal(current.items.length, 20);
    assert.equal(current.items[0].id, "22");
    assert.equal(current.nextCursor, 22);
  });
}
