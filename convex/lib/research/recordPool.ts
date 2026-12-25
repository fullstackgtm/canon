/**
 * How a research run works through its records: `lanes` at once, page after page, each record saved as soon as it is
 * done. No page waits for the slowest record of the one before. Pure: the run (researchAgentActions.ts) brings the
 * reading, the research and the saving.
 */

/** What the pool is doing when it asks for a page. */
export type PoolState = {
  /** Records being worked on now. */
  running: number;
  /** Records taken so far that are not saved yet. */
  unsaved: () => number;
  /** True once every record taken so far is saved; false if the pool stopped first. */
  saved: () => Promise<boolean>;
};

export type RecordPool<P, T, R> = {
  lanes: number;
  /** Results one save takes at most. */
  saveMax: number;
  /** The next page, asked for when a lane has nothing left to do; null when there is none to take, false to stop the pool. */
  next: (state: PoolState) => Promise<P | null | false>;
  items: (page: P) => readonly T[];
  /** One record. `stopped` aborts when a save or `next` says the run is over. */
  work: (item: T, page: P, stopped: AbortSignal) => Promise<R>;
  /**
   * Saves run one at a time, and what finishes during one goes in the next. `finished` are the pages this save
   * completes, in order: every record of theirs, and of every page before them, is saved with it. So the run's place
   * may move past them and no further. False stops the pool.
   */
  save: (results: R[], finished: P[]) => Promise<boolean>;
};

/**
 * False when a save or `next` stopped it. When reading a page or working on a record throws, the records already going are
 * finished and saved first. When a save throws, nothing more is saved. Either way the error is thrown at the end.
 */
export async function recordPool<P, T, R>(pool: RecordPool<P, T, R>): Promise<boolean> {
  type Open = { page: P; left: number };
  const stop = new AbortController();
  const queue: Array<{ item: T; from: Open }> = [];
  const open: Open[] = [];
  const done: Array<{ result: R; from: Open }> = [];
  let ended = false;
  let failure: { error: unknown } | undefined;
  let running = 0;
  let unsaved = 0;
  let waiting: Array<(going: boolean) => void> = [];
  const settle = () => {
    if (unsaved && !stop.signal.aborted) return;
    for (const resolve of waiting) resolve(!stop.signal.aborted);
    waiting = [];
  };

  let saving = false;
  let saves = Promise.resolve();
  const saveAll = async () => {
    try {
      while (!stop.signal.aborted && (done.length || open[0]?.left === 0)) {
        const batch = done.splice(0, pool.saveMax);
        for (const { from } of batch) from.left--;
        const finished: P[] = [];
        while (open[0]?.left === 0) finished.push(open.shift()!.page);
        if (!(await pool.save(batch.map((d) => d.result), finished))) stop.abort(new Error("The run stopped"));
        unsaved -= batch.length;
        settle();
      }
    } catch (error) {
      failure ??= { error };
      stop.abort(error);
      settle();
    }
    saving = false;
  };
  const save = () => {
    if (saving) return;
    saving = true;
    saves = saveAll();
  };

  let reading: Promise<void> | null = null;
  const read = async () => {
    try {
      const page = await pool.next({ running, unsaved: () => unsaved, saved: () => new Promise((resolve) => { waiting.push(resolve); settle(); }) });
      if (page === false) stop.abort(new Error("The run stopped"));
      // A record that threw meanwhile ended the pool: this page is not taken.
      if (!page || ended) ended = true;
      else {
        const items = pool.items(page);
        const from = { page, left: items.length };
        open.push(from);
        unsaved += items.length;
        for (const item of items) queue.push({ item, from });
        if (!items.length) save();
      }
    } catch (error) {
      failure ??= { error };
      ended = true;
    }
    reading = null;
  };

  await Promise.all(Array.from({ length: pool.lanes }, async () => {
    while (!stop.signal.aborted) {
      const job = queue.shift();
      if (!job) {
        if (ended) return;
        await (reading ??= read());
        continue;
      }
      running++;
      try {
        done.push({ result: await pool.work(job.item, job.from.page, stop.signal), from: job.from });
        save();
      } catch (error) {
        failure ??= { error };
        ended = true;
        // Neither this record nor the ones not started will be saved, so their page never counts as finished.
        unsaved -= 1 + queue.length;
        queue.length = 0;
        settle();
      } finally {
        running--;
      }
    }
  }));
  await saves;
  if (failure) throw failure.error;
  return !stop.signal.aborted;
}
