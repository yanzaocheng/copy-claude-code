// The work of a session, apart from any terminal: whether something runs (a turn, a compaction, a check), what stops
// it, what the user queued meanwhile and the questions open. The App (ui/repl.js) draws it and the web console reads
// it; neither starts or ends work itself.
//
// All work goes through run(), which ends it whatever happens and then calls onIdle: that sends what waited (the
// queue, a background agent's report, a restart asked for). Work that set the flags by hand and missed that left the
// messages typed meanwhile "queued" for good, and work that threw left the session busy.

export class SessionControl {
  // `onChange()`: something shown changed (draw again). `onIdle()`: the work ended.
  constructor({ onChange = () => {}, onIdle = () => {} } = {}) {
    this.onChange = onChange;
    this.onIdle = onIdle;
    this.busy = false; // work runs
    this.starting = false; // a turn is being started (its attachments are read): it counts as running already
    this.controller = null; // what stops the work (Esc, the page's stop)
    this.status = null; // what the work is when it is not a turn ('Compacting conversation', 'Testing API')
    this.startedAt = 0; // when the work (or the turn being started) began
    this.tokens = 0; // tokens streamed during it, for the spinner
    this.rateWait = null; // {resumeAt, label, polling, overloaded} while its request waits for a rate limit
    this.queue = []; // messages that came while it ran: [{text, images, display?, peer?}]
    this.dialogs = []; // questions open, the first one shown
  }

  get running() { return this.busy || this.starting; }

  // Hold the session for a turn whose content is still being made (it awaits the attachments): a second message sent
  // meanwhile queues instead of starting a turn of its own. False when something runs already.
  claim() {
    if (this.running) return false;
    this.starting = true;
    this.startedAt = Date.now();
    this.onChange();
    return true;
  }

  // The turn claimed did not start (making its content failed).
  release() {
    if (!this.starting) return;
    this.starting = false;
    this.onChange();
    this.onIdle();
  }

  // Run `work(signal)` as the session's work: busy until it settles, stopped through `signal`. What it returns or
  // throws is passed on. Refused (throws) while other work runs, or a turn claimed is being started (`claimed`: this
  // is that turn): two would share one stop and one end, and the turn would be lost.
  // `idle: false`: one step of a command that goes on after it (/connect checks a key, then reads the models): what
  // waited is sent when the command ends (App.onSubmit), not between its steps.
  async run({ status = null, claimed = false, idle = true } = {}, work) {
    if (this.busy || (this.starting && !claimed)) throw new Error('Something is running already: wait for it to finish (or press Esc).');
    this.starting = false;
    this.busy = true;
    this.controller = new AbortController();
    this.status = status;
    this.startedAt = Date.now();
    this.tokens = 0;
    this.onChange();
    try {
      return await work(this.controller.signal);
    } finally {
      this.busy = false;
      this.controller = null;
      this.status = null;
      this.rateWait = null; // (stopped while paused: no countdown may outlive it)
      this.onChange();
      if (idle) this.onIdle();
    }
  }

  // Stop the work. False when there is none, or it is being stopped already.
  interrupt() {
    if (!this.controller || this.controller.signal.aborted) return false;
    this.controller.abort();
    this.onChange();
    return true;
  }

  enqueue(item) {
    this.queue.push(item);
    this.onChange();
  }

  // Show `dialog` (a SelectDialog) after those open; resolves with its answer.
  ask(dialog) {
    return new Promise((resolve) => {
      const prev = dialog.onResolve;
      dialog.onResolve = (value) => {
        const i = this.dialogs.indexOf(dialog);
        if (i >= 0) this.dialogs.splice(i, 1);
        prev?.(value);
        resolve(value);
        this.onChange();
      };
      this.dialogs.push(dialog);
      this.onChange();
    });
  }

  // Every open question answered with its cancel value (Ctrl+C, the page's stop).
  cancelDialogs() {
    for (const d of this.dialogs.splice(0)) d.resolve(d.cancelValue);
  }
}
