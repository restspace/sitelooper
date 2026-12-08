import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { AnthropicProvider, OpenAICompatProvider, resolveProviderConfig, type Provider } from '../agent/llm.js';
import { buildSystemOne, resolveSystemOneConfig, type SystemOne } from '../agent/system-one.js';
import { runEscalatingInstruction, type AssertionCheck, type InstructionResult, type LoopActor, type SkillRecord } from '../agent/loop.js';
import { askedOutputs, literalOnlyAsks, partialReasons, runAssertStep, unansweredForStep } from './step-verdict.js';
import { executeTool } from '../agent/tools.js';
import { urlPattern as compiledUrlPattern, carryOpener, dropAbsentReadLocators, dropDeadReadLocators, fillParams, markReadsProven, stranded, stripRunValueCandidates, urlMatches, urlParts } from '../skills/compile.js';
import type { DriftTicket } from '../skills/repair.js';
import type { Page } from 'playwright-core';
import { MAX_STRAY_GESTURES_FOR_PIN, agentGesturesOutsideReplay, bindSkill, canAdoptPin, decideRepin, instructionEntry, learnFromInstruction, matchTemplate, pinCarriesFailedStep, pinEndsElsewhere, pinStartsElsewhere, pinStatus, publishedOutputs, reachedGateRefusal, replayReport, selectCandidates } from '../skills/learn.js';
import { threadStepParams } from '../skills/rethread.js';
import { buildFlow, consumedReportedOutputs, consumedUrlOutputs, ignorableRefs, jsonLeaves, lintFlowRefs, lintUnboundParams, lintUnpublishedOutputs, listFlows, liveReadsFor, liveReadsForRecovery, loadFlow, loadFlowFile, lookupOutput, mutatingIntent, noteOutputEvidence, pruneUnsourcedOutputs, recoveryRoute, remapParams, resolveInstruction, resolveStepParams, softResolveInstruction, saveFlow, staleInstructionIds, taskConstants, textMints, unbankedMutations, unreportedOutputs, urlOutputs, varyingValues, type RunSpecific, commentaryReport } from '../skills/flow.js';
import { applyRelabelToEntries, applyRelabelToSkills, relabelCases, requestRelabelPlan, runValueKeyRenames, withoutDeclaredRenames } from '../skills/relabel.js';
import { goalNamesRunValue, runIdsOf, runSlotsOf } from '../execution/delta.js';
import { goalSatisfied, pastDetours, renderChainStop, structural, type ReplayResult } from '../skills/replay.js';
import { detourSkippedNote } from '../execution/gates.js';
import { drainDrift, llmProposer, recordCandidateEvidence } from '../skills/repair.js';
import { cascadeProposer } from '../skills/repair-jev.js';
import { expectationDecisions, recordedTexts, recordedValues, threadingDecisions } from '../skills/triage.js';
import { triageSession } from '../skills/triage-jev.js';
import { inlineHealer } from '../skills/heal-jev.js';
import { actorShadow, type ActorShadow } from '../agent/actor-jev.js';
import { actingActor } from '../agent/actor-act.js';
import { bindParaphrase, concreteStart, eligibleSkills, type MatchSkill, type PickLiteral } from '../skills/paraphrase.js';
import { jevMatchSkill, jevPickLiteral } from '../skills/paraphrase-jev.js';
import { readBackDecider } from '../agent/readback-jev.js';
import type { ReadBackDecider } from '../agent/readback.js';
import { setInlineHealer } from '../skills/replay.js';
import { factStoreFor, flushSiteFacts } from '../skills/facts-url.js';
import { rewriteOrigins } from '../skills/facts-rewrite.js';
import { RunLedger, linkMintedParts, unseenGotoParts, describeLeaks, evidenced, fatal, navigationLeaks, scanForLeaks, slotKnownRunValues, urlVarianceValues, withoutOwnOutputs, type Leak } from '../skills/ledger.js';
import { quarantineLeakedSteps } from '../spec/rerecord.js';
import { rerecordFix } from '../spec/diagnostics.js';
import { originOf, type Skill } from '../skills/store.js';
import type { LocatorCandidate } from './recorder.js';
import { generateScript } from './codegen.js';
import { snapshot, waitForContent } from './refs.js';
import { ScriptRecorder, candidateExpr } from './recorder.js';
import { encodeFrame, LineDecoder, type CommandName, type FlowStepResult, type Frame, type Request } from '../shared/protocol.js';
import { aliasLegacyEnv, ensureSessionDir, socketPath, validateSessionName } from '../shared/paths.js';
import { literalCredentialsIn, markLiteralCredentials, setKnownCredentialHashes } from '../shared/secrets.js';
import { BrowserSession } from './browser.js';
import { DEFAULT_BROWSER_PROFILE, urlTrail } from '../execution/browser.js';
import { visitedUrlPart } from '../execution/url.js';
import { assertFailureKind } from '../execution/assert.js';
import { observedChange } from '../execution/lifecycle.js';
import { givenWarning, referenceValue, shownForReport, templateValue, typedWarning } from '../execution/report.js';
import { startPageSettled } from '../execution/action.js';
import { coverageComplete, recordedValueShown } from '../execution/snapshot.js';
import { captureSignature } from './diff.js';
import { recordedStandIn, referencableOutputs, selfNamingReadDrops } from '../skills/flow.js';
import { SessionState } from './state.js';
import { ValueFactObserver, linesOf, seedFragmentOf, shapeKeyOf, type ValueVerdict } from '../skills/facts-value.js';
import { SiteFactStore } from '../skills/facts.js';
import { writeShadow } from '../skills/shadow.js';
import type { ValueShadowRow } from '../skills/facts-value.js';
import { sourcingHoldOn } from '../agent/sourcing.js';
import { SessionDeclarations, isUsageError, missingDeclared, missingDeclaredSummary } from '../shared/declared-outputs.js';

interface DaemonOptions {
  session: string;
  headed?: boolean;
  record?: boolean;
  script?: boolean;
  learn?: boolean;
}

/**
 * Served immediately instead of queued behind the command in flight. These are
 * exactly the commands an operator needs *while* a `do` is misbehaving — if
 * they queue, observing and killing a stuck run is impossible precisely when
 * it matters. All of them are read-only w.r.t. the agent's history; `screenshot`
 * touches the page, which Playwright already serialises internally.
 */
const UNQUEUED_COMMANDS = new Set<CommandName>(['ping', 'config', 'screenshot', 'stop']);

/** How long `stop` lets an aborted instruction unwind before tearing down. */
const STOP_DRAIN_MS = 3_000;

/** How long `stop` waits for an advisory System One pass to finish logging. Its own fan-out deadline is 5s. */
const ADVISORY_DRAIN_MS = 6_000;

/**
 * How many stored candidates a flow step may actually replay (attempts that
 * ran at least one step) before giving up and recovering on the model.
 * Refusals (wrong page, unbindable params) are free and do not count.
 */
const MAX_CANDIDATE_ATTEMPTS = 3;
/** The most replay warnings a flow run step record carries. */
const MAX_STEP_WARNINGS = 20;


export class Daemon {
  private browser: BrowserSession;
  private state: SessionState;
  private server: net.Server | null = null;
  /** Serialise commands: the browser and the history are single-threaded resources. */
  private queue: Promise<unknown> = Promise.resolve();
  /** Aborts the instruction currently running, so `stop` can preempt it. */
  private inflight: AbortController | null = null;
  /** Output keys an instruction of this session declared (`do --output`) and reported: never declared again. */
  private declarations: SessionDeclarations | null = null;
  private get declared(): SessionDeclarations {
    return (this.declarations ??= new SessionDeclarations(this.opts.session));
  }
  /** The declared outputs of the `do` in flight, for the zero-model path (replayDirect). */
  private declaredNow: string[] = [];
  /**
   * Everything THIS RUN made — caller vars, ids minted in a url, values a
   * step reported — each with a binding saying how a later run re-derives its
   * own. A later instruction naming one of these is naming a value of this
   * run, not of the app, so compile must slot it; fwgr6 shipped n1's uid 62
   * times inside skill templates because recording had no such registry.
   * See notes/PLAN-provenance.md.
   */
  private ledger = new RunLedger();
  /**
   * The run's single source of "what did earlier runs settle about this
   * value?", handed to every gate that used to read characters instead.
   * Bound once so the ledger stays the only thing holding the verdicts —
   * seeded by runFlow, empty on a first recording.
   */
  private readonly runSpecific: RunSpecific = (value) => this.ledger.runSpecific(value);
  /** Instruction counter, so a ledger entry can say where it first appeared. */
  private instructionIndex = 0;

  constructor(private opts: DaemonOptions) {
    this.browser = new BrowserSession({
      session: opts.session,
      headed: opts.headed,
      record: opts.record,
      script: opts.script,
      learn: opts.learn,
    });
    this.state = new SessionState(opts.session);
    // Site facts (stage 3, consumer 3): the loop's sourcing hold reads the
    // origin's facts through the session state, as it reads `vars`.
    this.state.siteFacts = (url) => this.valueFacts()?.snapshot(url);
  }

  /** Bank what this instruction minted: url ids first, then reported values. */
  private noteMintedIds(entries: ReturnType<ScriptRecorder['entriesSince']>, stepId: string): void {
    let factUrl: string | undefined;
    // The instruction's captured lines (facts-value.ts linesOf), read once and only when a report needs them.
    let lines: string[] | undefined;
    for (const e of entries) {
      const url = e.k === 'step' ? e.diff?.url : e.k === 'instruction' ? e.url : undefined;
      // `landed`: a step's own non-navigation action put the browser here, so
      // a path digit run in the url is that step's record id at any length
      // (ledger.ts pathDigitPart; snipeit fwsi2 `/hardware/4`).
      // A goto is a landing for the record parts nothing earlier in the run
      // showed (ledger.ts unseenGotoParts; snipeit fwsi7's `goto /hardware/4`
      // after an eval read the new asset's link).
      const all = this.browser.script?.entries ?? [];
      const landedLabels =
        url && e.k === 'step' && e.tool === 'goto' ? unseenGotoParts(url, all.slice(0, Math.max(0, all.indexOf(e)))).map((p) => p.label) : [];
      // …and a part this instruction's own mutation minted and linked to, at
      // any position (ledger.ts linkMintedParts; kanboard fwkb41 `task_id=4`).
      const linkMinted = url && e.k === 'step' ? linkMintedParts(e, all.slice(0, Math.max(0, all.indexOf(e)))) : [];
      if (url) {
        const parts = urlParts(url);
        const admitOpts = { landed: e.k === 'step' && e.tool !== 'goto' && e.tool !== 'back', landedLabels, linkMinted };
        // Site facts (stage 1, consumer 3): the origin's reliable route facts
        // admit or refuse a part the rules alone would not; a daemon with no
        // learn store has no facts and the rules run unchanged.
        const admitted = this.ledger.addUrlIds(url, stepId, parts, admitOpts, this.valueFacts()?.snapshot(url));
        // Site facts (stage 0, shadow only): what the admission proves.
        this.valueFacts()?.noteUrl(url, parts, admitOpts, admitted, this.factVars());
        factUrl = url;
      }
      if (e.k === 'report') {
        for (const [name, value] of Object.entries(e.values ?? {})) {
          // No `basis`: a reported value's KIND is settled by looksLikeId
          // inside add(), so this is the shape prior and the entry says so.
          // The run really did produce the value — that is what `from:
          // 'output'` records — but "the run produced it" is not the same
          // claim as "it is a record id", and only the second can refuse an
          // export. This is the largest population reaching the ledger.
          // ...except a value no line of the page showed (flow.ts
          // commentaryReport): the model's conclusion, which no replay can
          // re-observe. Banked, it became a known value every later compile
          // slotted and an identity marker no run could fill (gitea fwgt17).
          if (commentaryReport(entries, name, String(value), this.factVars())) continue;
          // Site facts (stage 3, consumer 1): the origin's reliable value facts
          // decide the kind — a catalogue constant or a credential is text, a
          // mint or a value of the key's reliable mint shape is an identifier
          // at first sighting. No learn store or no url: no facts, as before.
          const reportFacts = factUrl ? this.valueFacts()?.snapshot(factUrl) : undefined;
          // Site facts (stage 4): a proper fragment of a name the app showed
          // before any run changed anything (a reliable seed fact) is the app's
          // data, not the run's — openproject fwop24's `admin_first_name =
          // "Bench"` of the seed admin "Bench Admin". Not banked, as the
          // commentary above; no facts, no skip.
          lines ??= linesOf(entries);
          const seedName = seedFragmentOf(reportFacts, String(value), lines);
          if (seedName !== null) {
            this.valueFacts()?.noteSeedFragment(factUrl, name, String(value), seedName);
            continue;
          }
          const banked = this.ledger.add(
            String(value),
            { from: 'output', step: stepId, name },
            reportFacts ? { shapeKey: shapeKeyOf(factUrl!, name) } : {},
            reportFacts,
          );
          this.valueFacts()?.noteReport(factUrl, name, String(value), banked, this.factVars(), lines);
        }
      }
    }
    // Site facts: the instruction's value-class facts and shadow rows.
    this.valueFacts()?.endInstruction({
      script: this.browser.script?.entries ?? [],
      entries,
      ledger: this.ledger.all(),
      vars: this.factVars(),
      runSpecific: this.runSpecific,
      sourcingHold: sourcingHoldOn(),
    });
    // …and the credential facts it may just have made reliable, to the scrub.
    const instr = entries.find((e) => e.k === 'instruction' && e.url);
    this.shareCredentialFacts(factUrl ?? (instr?.k === 'instruction' ? instr.url : undefined));
  }

  /**
   * Site facts, stage 3 consumer 4: hand the recorder's scrub the hashes of
   * the values this origin holds a reliable `credential` fact about
   * (secrets.ts setKnownCredentialHashes), so an ambiguous credential the app
   * shows outside its password field (fwgr68/fwkb39: the password is the
   * username) is scrubbed in the step's diff too. Called when the observer's
   * session begins (`open`, a flow run's start) and after every observation.
   * No learn store or no url: nothing is handed, and the scrub is today's.
   */
  private shareCredentialFacts(url: string | undefined): void {
    const facts = this.valueFacts();
    if (!facts || !url) return;
    setKnownCredentialHashes(facts.credentialHashes(url));
  }

  /**
   * The value-class fact observer (skills/facts-value.ts; site facts stage
   * 0, shadow only). Only while learning: facts live beside the skill store's
   * procedures, and a daemon without one writes nothing.
   */
  private valueFactObserver: ValueFactObserver | null = null;
  private valueFacts(): ValueFactObserver | null {
    const store = this.browser.learn;
    if (!store) return null;
    this.valueFactObserver ??= new ValueFactObserver(new SiteFactStore(store.dir), this.opts.session, store.dir);
    return this.valueFactObserver;
  }

  /** The session's declared var values (the runid), which a fact's evidence must never carry. */
  private factVars(): string[] {
    const declared = Object.values(this.state.vars ?? {}).filter((v): v is string => typeof v === 'string' && v.length > 0);
    // A flow run banks its vars on the ledger, not on the session state.
    const banked = this.ledger.all().filter((e) => e.binding.from === 'var').map((e) => e.value);
    return [...new Set([...declared, ...banked])];
  }

  /** Caller vars seeded once, so every producer sees the same run values. */
  private seedLedger(): void {
    // Vouched: a declared var is a run value whatever its length (`runid=k7`
    // is the documented example, and the length floor was dropping it).
    for (const [name, value] of Object.entries(this.state.vars ?? {})) this.ledger.add(value, { from: 'var', name }, { vouched: true });
  }

  /**
   * Scan a freshly compiled skill for values this run made. The flow export
   * scan (below) covers what a flow carries; this covers the STORE, which is
   * where the damage actually lands — an anchor holding the recording run's
   * runid still resolves on the run that recorded it, so the sweep passes and
   * the defect only shows up as a drift ticket two runs later.
   *
   * WARN, not ERROR: what is being measured is the ledger's coverage.
   */
  private reportSkillLeaks(learned: { compiled?: string; compiledAll?: string[] }, progress: (m: string) => void): void {
    const store = this.browser.learn;
    if (!store) return;
    const ids = learned.compiledAll ?? (learned.compiled ? [learned.compiled] : []);
    for (const id of ids) {
      const skill = store.get(id);
      if (!skill) continue;
      const leaks = scanForLeaks(skill, this.ledger, id);
      if (leaks.length) progress(`[learn] warning: ${leaks.length} run value(s) survived into ${id}:
${describeLeaks(leaks.slice(0, 6))}`);
    }
  }

  /**
   * Drop locator candidates carrying a value the ledger knows this run made.
   * Never empties a chain — a step with no way to find its element is worse
   * than one carrying a candidate that will miss. Returns how many went.
   */
  private stripLeakedCandidates(flow: import('../skills/flow.js').Flow, store: NonNullable<typeof this.browser.learn>): number {
    // Identifiers only, as `fatal` already insists: a reported status word
    // ("Ready") is banked as text, and stripping every candidate whose name
    // contains it ("Mark Ready") weakened chains permanently in the store.
    // ...less the task's constants, as compile's runValues are: a value the
    // app OFFERED before the run picked and reported it (flow.ts
    // taskConstants; odoo fwod84-n1's FURN_7777) is catalog data. Each value
    // carries whether evidence, not only its shape, made it an identifier —
    // the backstop in stripRunValueCandidates reads it.
    const constants = new Set(this.taskConstants());
    // A read located by the value it read, whose output a later step
    // references (flow.ts selfNamingReadDrops, round 63 odoo fwod88): that
    // rung finds the element on this run only. Dropped here, ahead of the run
    // values below and without the round-59 backstop; a position-only rest
    // is kept only with a point of the dropped rung's role. The task's
    // constants and the run's vars (the runid) keep their rungs.
    const session = new Set(this.sessionSkills(flow, store).map((s) => s.id));
    const vars = Object.values(this.state.vars ?? {}).filter((v): v is string => typeof v === 'string' && v.length > 0);
    const chainOf = (id: string): Skill[] | null => {
      const head = store.get(id);
      if (!head || !session.has(head.id)) return null;
      return (head.seq ? store.list(head.origin).filter((s) => s.seq?.chain === head.seq!.chain) : [head]).filter((s) => session.has(s.id));
    };
    // Site facts (stage 3, consumer 2): a reliable value fact decides where
    // it speaks. An entry a reliable `identifier` verdict names (a mint, the
    // key's mint shape) is a run value even banked as text or under three
    // characters, and even stated as a task constant (the identifier wins);
    // one a reliable `not-identifier` verdict names (a catalogue constant,
    // a credential) never is. Where no reliable fact speaks: today's rule.
    const verdicts = this.valueFacts()?.stripVerdicts(this.ledger.all(), flow.origin) ?? new Map<string, ValueVerdict>();
    const runValues = this.ledger
      .all()
      .filter((e) => {
        const verdict = verdicts.get(e.value);
        // The length floor stays whatever the verdict: stripping matches whole
        // tokens, and a one-digit id admitted by its label's shape ("4" under
        // task_id) would take `nth-of-type(4)` and `(4)` out of every chain.
        if (verdict) return verdict.kind === 'identifier' && e.value.length >= 3;
        return e.kind === 'identifier' && e.value.length >= 3 && !constants.has(e.value);
      })
      .map((e) => ({ value: e.value, evidence: e.basis !== 'shape' }));
    // Only a RUN VALUE — an identifier the ledger banked, less the task's
    // constants — is dropped: a board column's "Backlog" or a nav link's
    // "Tickets" is referenced by later steps too (the export references every
    // reported value) and names the same element on every run.
    const identifiers = new Set(runValues.map((r) => r.value));
    // Site facts (stage 0, shadow only): would the value-class facts strip the same values?
    // Stage 3: every value a verdict decided is weighed too, and its row says `applied`.
    this.valueFacts()?.stripRows(
      this.ledger.all().filter((e) => (e.kind === 'identifier' && e.value.length >= 3) || verdicts.has(e.value)),
      identifiers,
      `strip ${flow.name}`,
      { values: new Set(verdicts.keys()), origin: flow.origin },
    );
    let selfNamed = 0;
    const factConstant = (v: string) => constants.has(v) && verdicts.get(v)?.kind !== 'identifier';
    for (const t of selfNamingReadDrops(flow, chainOf, (v) => !identifiers.has(v) || factConstant(v) || vars.some((x) => v.includes(x)))) {
      store.put(t.skill);
      selfNamed += t.removed;
    }
    if (!runValues.length) return selfNamed;
    let removed = selfNamed;
    for (const skill of this.sessionSkills(flow, store)) {
      let touched = false;
      const walk = (steps: Skill['steps']): void => {
        for (const step of steps) {
          for (const [key, chain] of Object.entries(step.locators ?? {}) as [string, LocatorCandidate[]][]) {
            const kept = stripRunValueCandidates(chain, runValues);
            if (kept.length === chain.length) continue;
            removed += chain.length - kept.length;
            step.locators[key] = kept;
            touched = true;
          }
          if (step.body) walk(step.body);
        }
      };
      walk(skill.steps);
      if (touched) store.put(skill);
    }
    return removed;
  }

  /**
   * Give a skill a recovery compiled — and a flow step has just pinned — a
   * read for every output a later step references that the chain does not
   * publish (flow.ts liveReadsForRecovery), located by the value the recovery
   * reported on the page it ended on. The read lands on the chain's LAST
   * segment, exactly where the export appends (liveReadsFor), and only on a
   * skill this session compiled. The page is looked at now, after the step:
   * it is the page the next step starts on, which is where the export's
   * start-page arm looks — and only a complete look may source a candidate,
   * for the reason liveReadsFor gives (uniqueness is an absence claim).
   */
  private async readsForRepinned(
    flow: import('../skills/flow.js').Flow,
    step: import('../skills/flow.js').FlowStep,
    skillId: string,
    reported: Record<string, unknown>,
    progress: (line: string) => void,
  ): Promise<void> {
    const store = this.browser.learn;
    if (!store || !this.browser.isOpen) return;
    let lines: string[];
    try {
      const sig = await captureSignature(await this.browser.getPage());
      if (!sig || (sig.observation && !coverageComplete(sig.observation.coverage))) return;
      lines = sig.lines;
    } catch {
      return;
    }
    const values: Record<string, string> = {};
    for (const [k, v] of Object.entries(reported)) if (typeof v === 'string' && !/\{\{/.test(v)) values[k] = v;
    const publishes = (id: string): string[] | null => {
      const sk = store.get(id);
      if (!sk) return null;
      const chain = sk.seq ? store.list(sk.origin).filter((s) => s.seq?.chain === sk.seq!.chain) : [sk];
      return chain.flatMap((s) => publishedOutputs(s, chain));
    };
    const runIds = this.ledger.all().filter((e) => e.kind === 'identifier').map((e) => e.value);
    const runValue = (value: string): boolean => this.runSpecific(value) || stranded({ kind: 'text', text: value }, runIds);
    for (const live of liveReadsForRecovery(flow, step.id, skillId, values, lines, publishes, runValue)) {
      const head = store.get(live.skill);
      if (!head) continue;
      const tail = head.seq
        ? (store.list(head.origin).filter((s) => s.seq?.chain === head.seq!.chain).sort((a, b) => a.seq!.index - b.seq!.index).pop() ?? head)
        : head;
      if (tail.provenance?.session !== this.opts.session) continue;
      const updated = store.update(tail.id, (sk) => {
        // The whole chain: the tail may publish a {{dN}} its head minted (fwec8).
        const chain = head.seq ? store.list(head.origin).filter((s) => s.seq?.chain === head.seq!.chain) : [sk];
        if (sk.status === 'demoted' || publishedOutputs(sk, chain).includes(live.output)) return null;
        return { ...sk, steps: [...sk.steps, live.read] };
      });
      if (!updated) continue;
      progress(`[flow ${flow.name}] ${step.id}: added a read for ${live.output} to ${tail.id} (${live.read.locators.target.map(candidateExpr).join(', ')}; seen on the page the step ended on) — a later step references it and the skill this recovery compiled never read it`);
    }
  }

  /**
   * Apply this step's freshly-updated cross-run evidence to the skill it
   * replays: a read located by the very value it reported is retired once a
   * run has shown that value change (see `dropDeadReadLocators`).
   *
   * Here rather than at compile time because the signal does not exist at
   * compile time. The recording sees each value once; only a second run can
   * say whether `£ 133.33` was this record's total or the page's own text.
   * Run 1 proposes, run 2 decides — and run 1's store is never touched.
   */
  private retireDeadReadLocators(
    flow: import('../skills/flow.js').Flow,
    step: import('../skills/flow.js').FlowStep,
    progress: (line: string) => void,
  ): void {
    const store = this.browser.learn;
    const pinned = step.skill ? store?.get(step.skill) : null;
    if (!store || !pinned) return;
    // The value the RECORDING saw, for outputs a later run has contradicted.
    // `differed > 0` is permanent: one demonstration that a value moves is
    // not undone by later agreement.
    const volatileValues: Record<string, string> = {};
    for (const [name, ev] of Object.entries(step.outputEvidence ?? {})) {
      if (ev.differed < 1) continue;
      const recorded = step.recorded?.[name];
      if (typeof recorded === 'string' && recorded) volatileValues[name] = recorded;
    }
    if (!Object.keys(volatileValues).length) return;
    // The whole chain, not only the pinned head: a read the export added for a
    // referenced output (flow.ts liveReadsFor) sits on the chain's LAST
    // segment, and a later segment's reads publish this step's values too.
    const chain = pinned.seq ? store.list(pinned.origin).filter((s) => s.seq?.chain === pinned.seq!.chain) : [pinned];
    for (const skill of chain) {
      const copy: Skill = JSON.parse(JSON.stringify(skill)) as Skill;
      const removed = dropDeadReadLocators(copy.steps, volatileValues);
      if (!removed) continue;
      store.put(copy);
      progress(`[flow ${flow.name}] ${step.id}: retired ${removed} read locator(s) in ${skill.id} — the value they look for has changed since recording`);
    }
  }

  /**
   * Settle the SYNTHESIZED reads on this step's chain against what this run
   * just did with them (SkillStep.unproven).
   *
   * Two outcomes, both of them evidence this step's replay has only now
   * produced:
   *  - the read resolved and a value came back, so it is proved and the mark
   *    goes. That is the whole claim `unproven` makes — "no run has ever
   *    resolved this" — and one run is enough to end it.
   *  - the read has come back absent on every run that reached the step, so
   *    its candidates are retired (dropAbsentReadLocators). fwkb14 missed in
   *    n2 and again in n3 with nothing recording the fact; fwod52's chain was
   *    empty from the start. A read that resolved and came back "" is not
   *    absent (noteOutputEvidence tallies it `empty`): its locator found the
   *    element, and retiring it cost fwgt5 01-signin its only org_link read.
   *
   * Run 1 proposes, run 2 decides, exactly as `retireDeadReadLocators` above:
   * one absent run is a miss, two are a dead locator. Proving needs no second
   * run — a value that came back IS the observation.
   */
  private settleUnprovenReads(
    flow: import('../skills/flow.js').Flow,
    step: import('../skills/flow.js').FlowStep,
    progress: (line: string) => void,
  ): void {
    const store = this.browser.learn;
    const pinned = step.skill ? store?.get(step.skill) : null;
    if (!store || !pinned) return;
    const proven: string[] = [];
    const absent: string[] = [];
    for (const [name, ev] of Object.entries(step.outputEvidence ?? {})) {
      if (ev.same + ev.differed > 0) proven.push(name);
      else if ((ev.absent ?? 0) >= 2) absent.push(name);
    }
    if (!proven.length && !absent.length) return;
    // The whole chain, for the reason retireDeadReadLocators gives: a
    // synthesized read sits on the chain's LAST segment.
    const chain = pinned.seq ? store.list(pinned.origin).filter((s) => s.seq?.chain === pinned.seq!.chain) : [pinned];
    for (const skill of chain) {
      const copy: Skill = JSON.parse(JSON.stringify(skill)) as Skill;
      const cleared = proven.length ? markReadsProven(copy.steps, proven) : 0;
      const retired = absent.length ? dropAbsentReadLocators(copy.steps, absent) : 0;
      if (!cleared && !retired) continue;
      store.put(copy);
      if (cleared) progress(`[flow ${flow.name}] ${step.id}: ${cleared} synthesized read(s) in ${skill.id} proved — this run resolved them and read a value back`);
      if (retired) progress(`[flow ${flow.name}] ${step.id}: retired ${retired} unproven read locator(s) in ${skill.id} — they have matched nothing on every run that reached this step`);
    }
  }

  /**
   * Everything of this run's that survived into what the export will publish.
   * The SKILLS as well as the flow: a flow has no locators of its own, and a
   * locator is where a leak does its damage silently.
   */
  private leaksIn(flow: import('../skills/flow.js').Flow, store: NonNullable<typeof this.browser.learn>): Leak[] {
    const leaks = scanForLeaks(flow, this.ledger, 'flow');
    for (const sk of this.sessionSkills(flow, store)) leaks.push(...scanForLeaks(sk, this.ledger, sk.id));
    return leaks;
  }

  /**
   * The skills this run's ledger has any business rewriting: everything THIS
   * SESSION compiled, plus whatever the flow pinned.
   *
   * Pinned-only was too narrow. fwrd26l exported clean while two skills it had
   * just compiled still carried `RD-1015` and a creation date in a row-text
   * locator — unpinned, so unscanned, and selectCandidates will happily pick
   * one at replay because it binds the instruction. Session-scoped and not
   * store-wide, because a skill some EARLIER run made is not ours to rewrite:
   * a literal that looks like this run's value may have been legitimate in its.
   */
  private sessionSkills(flow: import('../skills/flow.js').Flow, store: NonNullable<typeof this.browser.learn>): Skill[] {
    const out = new Map<string, Skill>();
    for (const sk of store.list(flow.origin)) {
      if (sk.provenance?.session === this.opts.session) out.set(sk.id, sk);
    }
    for (const st of flow.steps) {
      const sk = st.skill ? store.get(st.skill) : null;
      if (sk) out.set(sk.id, sk);
    }
    return [...out.values()];
  }

  /**
   * Apply a report-key rename plan everywhere a name lives: the recorded
   * entries, the ledger's `output:` bindings, and every compiled skill of the
   * renamed instructions (read labels, reportTemplate keys, bindings). Returns
   * how many report keys moved. Shared by the model's relabel and the
   * deterministic run-value-key pass (relabel.ts runValueKeyRenames).
   */
  private applyRenamePlan(plan: import('../skills/relabel.js').RelabelPlan, entries: import('./recorder.js').RecordedEntry[], store: NonNullable<typeof this.browser.learn>): number {
    // A declared output's key (`do --output`) is never renamed (relabel.ts withoutDeclaredRenames).
    const kept = withoutDeclaredRenames(plan, entries);
    if (kept.dropped.length) console.error(`[relabel] kept ${kept.dropped.length} declared output name(s): ${kept.dropped.join('; ')}`);
    const applied = applyRelabelToEntries(entries, plan);
    // The ledger takes the same renames, or every renamed `output:`
    // origin stops resolving: buildFlow binds pinned skills against
    // knownValues(), and fwgr64's 07-report exported with no params because
    // its v3 origin said `grafana_host` while the ledger still said `ref`
    // (ledger.ts renameOutputs).
    for (const [index, renames] of plan) this.ledger.renameOutputs(`i${index}`, renames);
    // A skill may be the head of a segment chain whose LATER segment holds
    // the labelled read, so the whole chain takes the rename.
    const skillIndex = new Map<string, number>();
    for (const c of relabelCases(entries)) {
      if (!c.skill) continue;
      const sk = store.get(c.skill);
      if (!sk) continue;
      const chain = sk.seq ? store.list(sk.origin).filter((s) => s.seq?.chain === sk.seq!.chain) : [sk];
      for (const s of chain) skillIndex.set(s.id, c.index);
    }
    const skills = [...skillIndex.keys()].map((id) => store.get(id)).filter((s): s is NonNullable<typeof s> => Boolean(s));
    // Persist the objects applyRelabelToSkills MUTATED. The first cut
    // re-fetched with store.get(id) here — but get() re-reads from disk every
    // call, so it handed back pristine copies and the put was a no-op. The
    // skill-side rename silently never persisted on ANY run: fwkb1's flow said
    // {{01-open.column_3}} while its skill kept publishing
    // table_tr_first_child_th_2, both replays hit unresolved refs, and n3's
    // recovery — destination blanked — invented "Ready" and reported success.
    // One dead-reference bug in a new costume, exactly as relabel.ts's doc
    // comment warned.
    const byId = new Map(skills.map((s) => [s.id, s]));
    for (const id of applyRelabelToSkills(skills, plan, skillIndex)) {
      const sk = byId.get(id);
      if (sk) store.put(sk);
    }
    this.browser.script?.persist();
    return applied;
  }

  /** The run's values keyed by their ORIGIN, so a param can bind to where a value comes from. */
  private knownValues(): Record<string, string> {
    // Two values one origin showed: the latest sighting (ledger.ts byOrigin).
    return this.ledger.byOrigin();
  }

  /**
   * The ledger's reported values that the recording shows to be constants of
   * the task (flow.ts taskConstants) — judged over the WHOLE script, which
   * compile, seeing one instruction, cannot. Outputs only: a var is the run's
   * by declaration and a url id by position.
   */
  private taskConstants(): string[] {
    const entries = this.browser.script?.entries ?? [];
    const outputs = this.ledger.all().filter((e) => e.binding.from === 'output').map((e) => e.value);
    if (!entries.length || !outputs.length) return [];
    // Site facts (stage 3, consumer 3): the origin's value facts decide where
    // one is reliable (a constant is one, a mint never is); the snapshot is
    // the origin the recording last stood on. No learn store → no facts.
    let url: string | undefined;
    for (let i = entries.length - 1; i >= 0 && !url; i--) {
      const e = entries[i];
      url = e.k === 'step' ? e.diff?.url : e.k === 'instruction' ? e.url : undefined;
    }
    const facts = url ? this.valueFacts()?.snapshot(url) : undefined;
    return [...taskConstants(entries, outputs, Object.values(this.state.vars ?? {}), this.runSpecific, facts)];
  }

  /** The exact matcher found nothing: is this instruction a stored procedure in other words? */
  private async matchReworded(
    skills: import('../skills/store.js').Skill[],
    instruction: string,
    url: string,
    progress: (m: string) => void,
    anywhere = false,
  ): Promise<{ skill: import('../skills/store.js').Skill; params: Record<string, string> } | null> {
    const matcher = this.paraphraseMatcher();
    if (!matcher) return null;
    const started = Date.now();
    const eligible = eligibleSkills(skills, url, anywhere);
    const skill = eligible.length ? await matcher.match({ instruction, skills: eligible }, {}) : null;
    if (!skill) return null;
    const chain = skill.seq ? skills.filter((s) => s.id !== skill.id && s.seq?.chain === skill.seq!.chain) : [];
    const bound = await bindParaphrase(skill, instruction, this.knownValues(), matcher.pick, chain);
    const ms = Date.now() - started;
    if ('refused' in bound) {
      progress(`[skill] reworded instruction matched ${skill.id} but was not bound: ${bound.refused} (${ms}ms)`);
      this.state.recordSystemOneDecision({ site: 'bind.paraphrase', model: 'code', options: Object.keys(skill.params).length, chosen: null, confidence: 0, outcome: 'deferred', why: bound.refused, ms, detail: { skill: skill.id } });
      return null;
    }
    progress(`[skill] reworded instruction matched ${skill.id} and bound ${Object.keys(bound.params).length} blank(s) in ${ms}ms`);
    this.state.recordSystemOneDecision({ site: 'bind.paraphrase', model: 'code', options: Object.keys(skill.params).length, chosen: skill.id, confidence: 1, outcome: 'acted', ms, detail: { skill: skill.id, blanks: Object.keys(bound.params).join(',') } });
    return { skill, params: bound.params };
  }

  private provider(overrides: { provider?: string; model?: string; baseUrl?: string } = {}): Provider {
    return build(resolveProviderConfig(overrides));
  }

  /**
   * The escalation tier for a `do`, or null when disabled or when it would
   * resolve to the same model as the routine one (retrying a blocked
   * instruction on the model that just blocked buys nothing).
   */
  private fallbackProvider(
    overrides: { provider?: string; model?: string; baseUrl?: string; fallbackModel?: string } = {},
    primary?: Provider,
  ): Provider | null {
    const config = resolveProviderConfig(overrides);
    if (!config.fallbackModel || config.fallbackModel === primary?.model) return null;
    // A different model must not inherit the main model's extraBody: routing
    // pins are per-model calibration (see ProviderConfig.extraBody).
    return build({ ...config, model: config.fallbackModel, extraBody: config.fallbackExtraBody });
  }

  /**
   * The model flow recovery uses. Unlike the escalation fallback this is NOT
   * gated by whether per-step escalation is enabled — recovering a drifted
   * flow step is a deliberate, hard task, so it goes to the strongest model
   * available: an explicit override, else the configured fallback model, else
   * the routine model (when none is configured).
   */
  private recoveryProvider(overrideModel?: string): Provider {
    const config = resolveProviderConfig();
    const model = overrideModel || (config.fallbackModel && config.fallbackModel !== 'none' ? config.fallbackModel : config.model);
    // Same rule as fallbackProvider: extraBody is main-model calibration, so
    // a recovery built for a different model takes fallbackExtraBody. This is
    // what aborted relabel on 3 of 4 live runs — the bench's Baidu pin
    // (chosen for deepseek-v4-flash) forced glm-5.3 through a slow upstream:
    // 25.5s measured with the pin vs 3.9s without, against a 75s timebox.
    return build({ ...config, model, ...(model !== config.model ? { extraBody: config.fallbackExtraBody } : {}) });
  }

  /**
   * The optional System One tier (Jev), or null when no TypeSafe key is
   * configured or it is switched off. It sits BELOW the routine model: it can
   * only pick among options code enumerated, so every site that uses it keeps
   * its existing model path for a null here, a thrown ask, or a low-confidence
   * answer — all three are the same "Jev had nothing to say". Resolved per
   * call, like the providers, so `config set jev off` applies to the next ask.
   */
  private systemOne(overrides: { off?: boolean } = {}): SystemOne | null {
    return buildSystemOne(resolveSystemOneConfig(overrides), (model, usage) => this.state.recordSystemOneUsage(model, usage));
  }

  /**
   * notes/PLAN-jev.md step 5, the shadow actor: MEASUREMENT ONLY. Beside every real
   * model turn it builds the candidate actions, asks Jev, and logs whether the
   * model's actual action was offered and whether Jev picked it — which,
   * weighted by that turn's model time, is the share of model time a Jev actor
   * could take. Off unless SITELOOPER_JEV_SHADOW=actor: it costs one extra
   * read-only page observation per turn, taken while the model is thinking.
   * One per daemon, so its history is continuous across instructions.
   */
  private actor: ActorShadow | null | undefined;
  private actorShadow(): ActorShadow | undefined {
    if (this.actor === undefined) {
      const s1 = process.env.SITELOOPER_JEV_SHADOW === 'actor' ? this.systemOne() : null;
      this.actor = s1 ? actorShadow(s1, { sink: (d) => this.state.recordSystemOneDecision(d) }) : null;
    }
    return this.actor ?? undefined;
  }

  /**
   * notes/PLAN-jev.md §4c step 7, the actor that ACTS — an experiment, off unless
   * SITELOOPER_JEV_ACTOR=act. Before the model is asked, Jev may take a click,
   * fill, select or check it is confident of; everything else, and any
   * failure, is the model's. The shadow is measurement beside the model and
   * this replaces part of the model, so the two are never on together.
   */
  private acting: LoopActor | null | undefined;
  private actingActor(): LoopActor | undefined {
    if (this.acting === undefined) {
      const mode = process.env.SITELOOPER_JEV_ACTOR;
      const s1 = mode === 'act' || mode === 'mute' ? this.systemOne() : null;
      this.acting = s1 ? actingActor(s1, { sink: (d) => this.state.recordSystemOneDecision(d), mute: mode === 'mute' }) : null;
    }
    return this.acting ?? undefined;
  }

  /**
   * notes/PLAN-jev.md §6 bet 1: a REWORDED instruction matched to a validated skill and replayed
   * without the model. An experiment, off unless SITELOOPER_JEV_MATCH=on. It runs only after
   * the exact matcher found nothing, only among skills the exact matcher would itself accept
   * (verified, a chain's head, starting on this page), and only when every blank binds —
   * otherwise the model runs the instruction as it always did.
   */
  private paraphrase: { match: MatchSkill; pick: PickLiteral } | null | undefined;
  private paraphraseMatcher(): { match: MatchSkill; pick: PickLiteral } | undefined {
    if (this.paraphrase === undefined) {
      const s1 = process.env.SITELOOPER_JEV_MATCH === 'on' ? this.systemOne() : null;
      const sink = (d: Parameters<SessionState['recordSystemOneDecision']>[0]) => this.state.recordSystemOneDecision(d);
      this.paraphrase = s1 ? { match: jevMatchSkill(s1, sink), pick: jevPickLiteral(s1, sink) } : null;
    }
    return this.paraphrase ?? undefined;
  }

  /**
   * Site C's ballot (notes/PLAN-jev.md): which element a reported value is read back
   * from when the page shows it in several places. Code settles the rest
   * before this is asked (exactly one displayer, or provably none); resolved
   * per ask, so `config set jev off` applies to the next instruction, and with
   * no key loop.ts's cascade ends where it always did, at the model.
   */
  private locateReadBack(): ReadBackDecider | undefined {
    if (!this.systemOne()) return undefined;
    return async (ask, ctx) => {
      const s1 = this.systemOne();
      const decide = s1 ? readBackDecider(s1, (d) => this.state.recordSystemOneDecision(d)) : null;
      return decide ? decide(ask, ctx) : null;
    };
  }

  /** Advisory System One passes still in flight; `stop` gives them a bounded moment to log. */
  private advisory: Promise<unknown>[] = [];

  /**
   * Sites I and J, ADVISORY (notes/PLAN-jev.md step 2): log where the shape rules
   * and Jev disagree about a threaded value or a recorded expectation line.
   * It changes nothing — the flow, the skills and the artifact are byte for
   * byte what they were, and compile never reads what this writes — and a
   * failure is indistinguishable from Jev being absent. The rows land in
   * system-one.jsonl with `agrees`; the disagreements are the dataset that
   * decides whether either site ever gets a say.
   */
  private shadowTriage(entries: ReturnType<NonNullable<typeof this.browser.script>['entriesThisTake']>): void {
    const s1 = this.systemOne();
    if (!s1) return;
    try {
      const lastReport = [...entries].reverse().find((e) => e.k === 'report' && e.status === 'success');
      const input = {
        occurrences: threadingDecisions(recordedValues(entries, this.state.vars), recordedTexts(entries)),
        expectations: expectationDecisions({
          entries,
          slots: new Map(Object.entries(this.knownValues())),
          reportValues: lastReport && lastReport.k === 'report' ? (lastReport.values ?? {}) : {},
        }),
      };
      this.advisory.push(
        triageSession(s1, input, (d) => this.state.recordSystemOneDecision(d)).then((s) => {
          console.error(`[triage] jev disagreed with the rules on ${s.occurrences.disagreed}/${s.occurrences.asked} value occurrence(s) and ${s.expectations.disagreed}/${s.expectations.asked} expectation line(s) in ${s.ms}ms`);
          for (const why of s.deferred) console.error(`[triage] ${why}`);
        }),
      );
    } catch (err) {
      // Enumeration is pure, but it walks a whole recording: whatever it
      // trips on must not cost the export this runs beside.
      console.error(`[triage] skipped: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  async listen(): Promise<void> {
    // Site B (notes/PLAN-jev.md): a replayed step whose whole locator chain misses is
    // offered a live-page proposal before it costs a model recovery. Registered
    // rather than passed, because the tool layer that builds ReplayOptions is
    // neutral about deciders; resolved per ask, so `config set jev off` applies
    // to the next step, and with no key this returns null — a dead chain is
    // then exactly what it was before.
    setInlineHealer(async (req) => {
      const s1 = this.systemOne();
      return s1 ? inlineHealer(s1, (d) => this.state.recordSystemOneDecision(d))(req) : null;
    });
    const sock = socketPath(this.opts.session);
    if (process.platform !== 'win32' && fs.existsSync(sock)) fs.unlinkSync(sock);
    this.server = net.createServer((conn) => this.handleConnection(conn));
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(sock, resolve);
    });
  }

  private handleConnection(conn: net.Socket): void {
    const decoder = new LineDecoder<Request>();
    conn.on('data', (chunk) => {
      let requests: Request[];
      try {
        requests = decoder.push(chunk);
      } catch (err) {
        conn.write(encodeFrame({ id: -1, type: 'result', ok: false, errorKind: 'infra', error: `bad request: ${err}` }));
        return;
      }
      for (const req of requests) {
        if (UNQUEUED_COMMANDS.has(req.command)) void this.serve(conn, req).catch(() => {});
        else this.queue = this.queue.then(() => this.serve(conn, req)).catch(() => {});
      }
    });
    conn.on('error', () => {});
  }

  private send(conn: net.Socket, frame: Frame): void {
    if (!conn.destroyed) conn.write(encodeFrame(frame));
  }

  private async serve(conn: net.Socket, req: Request): Promise<void> {
    try {
      const data = await this.execute(req, (message) => this.send(conn, { id: req.id, type: 'progress', message }));
      this.send(conn, { id: req.id, type: 'result', ok: true, data });
      if (req.command === 'stop') {
        conn.end();
        await this.shutdown();
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const infra = /no API key|could not launch|LLM HTTP|LLM request failed/.test(message);
      this.send(conn, {
        id: req.id,
        type: 'result',
        ok: false,
        error: message,
        errorKind: isUsageError(err) ? 'usage' : infra ? 'infra' : 'command',
      });
    }
  }

  private async execute(req: Request, progress: (m: string) => void): Promise<unknown> {
    const a = req.args ?? {};
    switch (req.command) {
      case 'ping':
        // The store rides on ping so the CLI can refuse to reuse a daemon
        // whose store is not the one the command wants (protocol.ts storeMismatch).
        // `launch`: how it was started, so the CLI can say when a launch-only
        // flag given now (--headed, --record, --script) cannot apply.
        return {
          pid: process.pid,
          session: this.opts.session,
          learning: Boolean(this.browser.learn),
          skillsDir: this.browser.learn?.dir ?? null,
          launch: { headed: Boolean(this.opts.headed || process.env.SITELOOPER_HEADED === '1'), record: this.browser.recording, script: Boolean(this.browser.script) },
        };

      case 'open': {
        // A recording's session begins here: the scrub learns the origin's credential facts.
        this.shareCredentialFacts(String(a.url));
        const page = await this.browser.getPage();
        await page.goto(String(a.url), { waitUntil: 'load', timeout: 30_000 });
        // `load` fires before a client-rendered app has painted, and the very
        // next thing anyone does with an opened page is snapshot it.
        await waitForContent(page);
        // `open` drives the page directly rather than through a tool call, so
        // it has to record its own navigation or a recorded script would start
        // wherever the first instruction happened to find the browser.
        const recorder = this.browser.script;
        if (recorder) recorder.commit(await recorder.prepare(page, 'goto', { url: String(a.url) }), 'ok');
        return { url: page.url(), title: await page.title() };
      }

      case 'peek': {
        const page = await this.browser.getPage();
        return {
          url: page.url(),
          title: await page.title(),
          snapshot: await snapshot(page, {
            selector: a.selector ? String(a.selector) : undefined,
            interactiveOnly: Boolean(a.interactiveOnly),
          }),
        };
      }

      case 'screenshot': {
        const page = await this.browser.getPage();
        const file = a.path
          ? path.resolve(String(a.path))
          : path.join(ensureSessionDir(this.opts.session), 'screenshots', `shot-${Date.now()}.jpg`);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        await page.screenshot({ path: file, type: 'jpeg', fullPage: Boolean(a.fullPage) });
        return { path: file };
      }

      case 'brief':
        this.state.setBriefing(String(a.text ?? ''), Boolean(a.append));
        return { briefingChars: this.state.briefing.length };

      case 'note':
        this.state.addNote(String(a.text ?? ''));
        return { notes: this.state.notes.length };

      case 'reset': {
        // Clears the LLM conversation only — browser page, cookies, briefing,
        // and notes are untouched. Lets a caller that tracks its own compact
        // progress summary (e.g. via `note`) avoid resending the full raw
        // tool-call history on every subsequent `do`, without losing login
        // state or restarting the browser.
        const before = this.state.messages.length;
        this.state.messages = [];
        return { clearedMessages: before };
      }

      // `assert` is `do` under another contract, not another path: the same
      // zero-model replay, agent loop and learning. What differs is what the
      // model may do (LoopOptions.assert: observe, and state the condition as
      // wait_for calls) and what a stored ASSERTION's miss means — the answer,
      // returned as a failure, never a stop the agent takes over from
      // (execution/assert.ts).
      case 'do':
      case 'assert': {
        const asserting = req.command === 'assert';
        const declared = this.declared.declare(a.outputs, asserting);
        const overrides = {
          provider: a.provider ? String(a.provider) : undefined,
          model: a.model ? String(a.model) : undefined,
          baseUrl: a.baseUrl ? String(a.baseUrl) : undefined,
          fallbackModel: a.fallbackModel ? String(a.fallbackModel) : undefined,
        };
        const provider = this.provider(overrides);
        const fallback = a.escalate === false ? null : this.fallbackProvider(overrides, provider);
        const controller = new AbortController();
        this.inflight = controller;
        // A credential that arrived as ITSELF (a shell expanded `$APP_PASSWORD`
        // inside double quotes: fwrd83) is its marker again before the model,
        // the recorder or any store sees the instruction (FIX AH, secrets.ts).
        const literal = markLiteralCredentials(String(a.instruction));
        const instruction = literal.text;
        if (literal.names.length) {
          progress(`[secrets] the instruction carried the value of ${literal.names.join(', ')} in the clear; recorded as ${literal.names.map((n) => `{{env:${n}}}`).join(', ')} (pass markers in single quotes, never $NAME)`);
        }
        const screenshotDir = path.join(ensureSessionDir(this.opts.session), 'screenshots');
        const loopOpts = {
          maxTurns: typeof a.maxTurns === 'number' ? a.maxTurns : 30,
          timeoutMs: (typeof a.timeoutS === 'number' ? a.timeoutS : 300) * 1000,
          ...(typeof a.turnTimeoutS === 'number' ? { turnTimeoutMs: a.turnTimeoutS * 1000 } : {}),
          screenshotDir,
          signal: controller.signal,
          onProgress: progress,
          // An assertion takes no first-tier actor (it would act) and sources
          // no read-backs (it publishes nothing).
          ...(asserting ? { assert: true as const } : this.actingActor() ? { actor: this.actingActor() } : this.actorShadow() ? { shadow: this.actorShadow() } : {}),
          ...(!asserting && this.locateReadBack() ? { locateReadBack: this.locateReadBack()! } : {}),
          ...(declared.length ? { declaredOutputs: declared } : {}),
        };
        // Where this instruction's recording starts, so learning can read back
        // exactly what it did (and nothing from earlier instructions).
        const mark = this.browser.script?.mark() ?? 0;
        this.declaredNow = declared;
        try {
          // Zero-model path: a validated skill whose template matches this
          // instruction word for word replays without any LLM call. If it
          // stops part-way the agent takes over with the partial result in
          // hand, exactly as it would after calling run_skill itself.
          const direct = await this.replayDirect(instruction, screenshotDir, controller.signal, progress, undefined, asserting ? { assert: true } : undefined);
          // The stored assertion this command replayed, when it did: its
          // checks are the result's `assertions`, and its miss is final.
          const replayedAssert = asserting && direct.replayed?.skill.assert ? direct.replayed : null;
          let result: InstructionResult;
          if (direct.done) {
            result = replayedAssert ? { ...direct.done, assertions: replayedAssertions(replayedAssert.skill, replayedAssert.params) } : direct.done;
          } else if (replayedAssert && direct.partial) {
            // A direct replay of a stored assertion that missed: exit 1, no
            // agent. The model locating the element again and finding the
            // condition some other way is exactly the recovery an assertion
            // must not have (contract: failure policy).
            result = this.missedAssertion(instruction, replayedAssert, direct.partial, controller.signal.aborted);
            progress(`[assert] ${replayedAssert.skill.id} did not hold at step ${direct.partial.failedAt ?? '?'} — returned as the answer, without the model`);
          } else {
            result = await runEscalatingInstruction(
              provider,
              fallback,
              this.browser,
              this.state,
              direct.prelude ? `${instruction}\n\n${direct.prelude}` : instruction,
              // After a part-way replay the recording already holds this
              // instruction's group (opened by replayDirect); the model's
              // continuation is filed into it as a resume, not a new step.
              { ...loopOpts, ...(direct.prelude ? { recordAs: { text: instruction, resume: true as const } } : {}) },
            );
            if (direct.partial && result.skill) result.skill = { ...result.skill, ...direct.partial, listed: result.skill.listed };
          }
          // Bank the ids this instruction minted AFTER compiling it (below,
          // noteMintedIds), before the NEXT instruction compiles: a value first
          // seen in this instruction's own url is known by the time a later
          // instruction names it, and that compile treats it as a run value
          // rather than app furniture. Not before: this compile would then see
          // its own reported values as known and slot them as params bound to
          // itself — the output-as-input the flow runner filters out with
          // withoutOwnOutputs (fwod60 02-create). Its own url mints are
          // compile's to find in the recording (discoverMinted, and the
          // sourceless-goto rule in compileSkills; snipeit fwsi7). The comment
          // said "BEFORE" while the code has always banked after.
          const entriesSince = this.browser.script?.entriesSince(mark) ?? [];
          this.instructionIndex += 1;
          this.ledger.beginInstruction(this.instructionIndex);
          this.seedLedger();
          const learned = this.browser.learn
            ? learnFromInstruction(this.browser.learn, {
                result,
                instruction,
                // A popup an earlier instruction opened and left open, that
                // this one's first gesture acts in, is carried in front of its
                // procedure (compile.ts carryOpener, gitea fwgt1-n1 04-set).
                entries: carryOpener(this.browser.script?.entries.slice(0, mark) ?? [], entriesSince),
                // What the run showed before this instruction, for compile's
                // sourceless-goto rule (snipeit fwsi7).
                before: this.browser.script?.entries.slice(0, mark) ?? [],
                session: this.opts.session,
                model: provider.model,
                vars: this.knownValues(),
                // Reported values an instruction stated before the run showed
                // them: task constants, which must not strand a locator
                // (flow.ts taskConstants; snipeit fwsi4 05-open, espocrm fwec3).
                taskConstants: this.taskConstants(),
                // Record numbers an earlier instruction minted as page text and
                // the run has named since (flow.ts textMints, repairdesk fwrd85).
                mintedValues: textMints(this.browser.script?.entries ?? []),
              })
            : null;
          this.noteMintedIds(entriesSince, `i${this.instructionIndex}`);
          if (learned) progress(`[learn] ${describeLearned(learned)}`);
          if (learned) this.reportSkillLeaks(learned, progress);
          const pinned = learned?.compiled ?? learned?.merged ?? result.skill?.invoked;
          if (pinned) this.browser.script?.pinSkill(pinned);
          if (result.skill) this.state.recordSkill(result.skill, learned);
          // A declared key is the session's once an instruction reported it (a failed one may be retried).
          if (result.report.status === 'success') this.declared.claim(declared);
          return {
            ...result,
            model: provider.model,
            ...(fallback ? { fallbackModel: fallback.model } : {}),
            ...(learned ? { learned } : {}),
          };
        } finally {
          this.declaredNow = [];
          if (this.inflight === controller) this.inflight = null;
        }
      }

      case 'script': {
        // Fall back to a disk-backed recorder so a session that recorded and
        // then restarted (or that is being read by a second CLI call) can still
        // generate — script.jsonl is the source of truth, not process memory.
        const recorder = this.browser.script ?? new ScriptRecorder(this.opts.session);
        const steps = recorder.entries.filter((e) => e.k === 'step').length;
        if (a.clear && !a.path) {
          recorder.clear();
          return { cleared: true, steps };
        }
        if (!steps) {
          throw new Error(
            'nothing recorded for this session — start it with --script (or SITELOOPER_SCRIPT=1) before running instructions',
          );
        }
        const file = a.path
          ? path.resolve(String(a.path))
          : path.join(ensureSessionDir(this.opts.session), 'recorded.spec.ts');
        const source = generateScript(recorder.entries, {
          session: this.opts.session,
          title: a.title ? String(a.title) : undefined,
        });
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, source);
        if (a.clear) recorder.clear();
        return {
          path: file,
          steps,
          instructions: recorder.entries.filter((e) => e.k === 'instruction').length,
          recording: Boolean(this.browser.script),
          cleared: Boolean(a.clear),
        };
      }

      case 'config': {
        const cfg = resolveProviderConfig();
        const jev = resolveSystemOneConfig();
        return {
          session: this.opts.session,
          pid: process.pid,
          provider: cfg.provider,
          providerSource: cfg.providerSource ?? null,
          model: cfg.model,
          fallbackModel: cfg.fallbackModel ?? null,
          baseUrl: cfg.baseUrl,
          extraBody: cfg.extraBody ?? null,
          apiKeySet: Boolean(cfg.apiKey),
          apiKeyEnvVars: cfg.keyEnvVars,
          sessionDir: ensureSessionDir(this.opts.session),
          briefingChars: this.state.briefing.length,
          recording: this.browser.recording,
          browser: this.browser.profile,
          scriptRecording: Boolean(this.browser.script),
          scriptSteps: this.browser.script?.entries.filter((e) => e.k === 'step').length ?? 0,
          learning: Boolean(this.browser.learn),
          skillsDir: this.browser.learn?.dir ?? null,
          skills: this.browser.learn ? this.state.skills : null,
          notes: this.state.notes,
          usage: this.state.usage,
          usageByModel: this.state.usageByModel,
          servedByModel: this.state.servedByModel,
          timing: this.state.timing,
          systemOne: {
            enabled: jev.enabled,
            mode: jev.mode,
            model: jev.model,
            apiKeySet: Boolean(jev.apiKey),
            apiKeyEnvVars: jev.keyEnvVars,
            usage: this.state.systemOne,
            ...this.state.systemOneDecisions,
          },
          historyMessages: this.state.messages.length,
        };
      }

      case 'var': {
        const name = String(a.name ?? '').trim();
        if (!name) throw new Error('var requires a name (e.g. `var runid=k7`)');
        this.state.setVar(name, String(a.value ?? ''));
        // Banked now, not only after the next instruction (seedLedger in
        // `do`): the zero-model match binds a slot the template never states
        // by its origin (learn.ts bindSkill), and a session's FIRST instruction
        // found no `var:<name>` there. assert-e2e: `var runid=q9`, `open`,
        // then a stored assertion whose count check carries the runid only in
        // a fallback locator bound nothing and was handed to the model.
        this.seedLedger();
        return { vars: this.state.vars };
      }

      case 'flow': {
        // Read-only flow inspection served from disk; the daemon holds no flow state.
        if (a.op === 'list') return { flows: listFlowsSummary() };
        if (a.op === 'show') {
          const flow = loadFlow(String(a.name ?? ''));
          if (!flow) throw new Error(`no flow "${a.name}"`);
          return { flow };
        }
        throw new Error(`unknown flow op ${JSON.stringify(a.op)}`);
      }

      case 'run': {
        const controller = new AbortController();
        this.inflight = controller;
        try {
          return await this.runFlow(String(a.name ?? ''), (a.vars as Record<string, string>) ?? {}, {
            maxTurns: typeof a.maxTurns === 'number' ? a.maxTurns : 30,
            // Flow recovery goes straight to the strong model on a step that
            // is by definition no longer straightforward — give it double the
            // interactive default (swg2-n3 step 05 died mid-recovery at 300s).
            timeoutMs: (typeof a.timeoutS === 'number' ? a.timeoutS : 600) * 1000,
            ...(typeof a.turnTimeoutS === 'number' ? { turnTimeoutMs: a.turnTimeoutS * 1000 } : {}),
            provider: this.provider(),
            fallback: a.escalate === false ? null : this.fallbackProvider({}, this.provider()),
            // Recovery goes STRAIGHT to the strong model: a step that failed to
            // replay is, by definition, no longer the straightforward case the
            // cheap model handled at record time. Resolves to the configured
            // fallback model (even when per-step escalation is off), or an
            // explicit --recovery-model, falling back to the routine model.
            recovery: this.recoveryProvider(a.recoveryModel ? String(a.recoveryModel) : undefined),
            signal: controller.signal,
            progress,
          });
        } finally {
          if (this.inflight === controller) this.inflight = null;
        }
      }

      /**
       * Drain a run's drift tickets IN SESSION, before the browser closes.
       *
       * This is the whole difference between a repair that works and one that
       * reports "no-proposal": patch-segment has to look at the drifted
       * control on a page that is signed in and reachable, and the only
       * process holding such a page is this one. A cold pass in a fresh
       * browser gets the login screen for every authenticated url, and cannot
       * reach a page whose url carries an id this run minted at all.
       *
       * The store is the daemon's own (`SITELOOPER_SKILLS_DIR`-honouring, so
       * `sitelooper repair` points it at a throwaway temp store), and the
       * proposer runs on the recovery model — the same tier flow recovery
       * uses, for the same reason: a dead chain is not the easy case.
       */
      case 'patch': {
        const store = this.browser.learn;
        if (!store) throw new Error('this session has no skill store (start it with --learn or SITELOOPER_SKILLS=1)');
        const tickets = (a.tickets as DriftTicket[]) ?? [];
        const dryRun = a.dryRun === true;
        const model = a.model ? String(a.model) : undefined;
        const provider = this.recoveryProvider(model);
        const summary = await drainDrift(store, tickets, {
          dryRun,
          model: provider.model,
          // Jev picks first when it is configured and sure; the model proposer is
          // the last element either way, so with no key this IS llmProposer.
          propose: cascadeProposer(this.systemOne(), llmProposer(provider), (d) => this.state.recordSystemOneDecision(d)),
          openPage: async (url: string) => {
            const page = await this.browser.getPage();
            if (page.url() !== url) {
              progress(`[patch] revisiting ${url}`);
              await page.goto(url, { waitUntil: 'load', timeout: 30_000 }).catch(() => {});
              await waitForContent(page).catch(() => {});
            }
            return page;
          },
        });
        progress(`[patch] ${tickets.length} ticket(s) → ${summary.promoted.length} promoted, ${summary.patched.length} patched, ${summary.reRecord.length} re-record, ${summary.skipped.length} skipped`);
        return { tickets: tickets.length, ...summary };
      }

      case 'stop': {
        // Preempt rather than wait: an operator reaching for `stop` wants the
        // run dead now. The aborted instruction still returns a blocked report
        // (with its actions log) to whoever asked for it.
        const preempted = Boolean(this.inflight);
        this.inflight?.abort();
        if (preempted) {
          await Promise.race([this.queue.catch(() => {}), delay(STOP_DRAIN_MS)]);
        }
        // Close the browser here rather than leaving it to shutdown(): a
        // recorded video is only written out when the context closes, so the
        // files must exist before this result frame goes out. close() is
        // idempotent, so shutdown()'s call becomes a no-op.
        // Export the session as a replayable flow before the context closes.
        let savedFlow;
        if (a.saveFlow) {
          try {
            savedFlow = await this.exportFlow(String(a.saveFlow));
          } catch (err) {
            const message = err instanceof Error ? err.message : String(err);
            // Swallowing this into a result field is how a refused export went
            // unnoticed through a whole sweep: nothing prints it.
            console.error(`[flow] export failed: ${message}`);
            savedFlow = { error: message };
          }
        }
        const videos = await this.browser.close();
        // The daemon exits after this frame, and an advisory pass that dies
        // with it logged nothing. Bounded: it has usually finished while the
        // export and the video write-out ran.
        await Promise.race([Promise.allSettled([...this.advisory, this.actor?.drain(ADVISORY_DRAIN_MS)]), delay(ADVISORY_DRAIN_MS)]);
        return { stopping: true, preempted, videos, ...(savedFlow ? { flow: savedFlow } : {}) };
      }

      default:
        throw new Error(`unknown command: ${(req as Request).command}`);
    }
  }

  /**
   * Export the current learning session as a flow: the instructions it issued,
   * in order, each pinned to the skill it used and to the values it read back,
   * with declared run variables turned into references. Requires learning mode
   * (the recording is the source) and a session that ran at least one step.
   */
  private async exportFlow(name: string): Promise<{ path: string; name: string; steps: number; vars: string[]; warnings?: string[] }> {
    if (!this.browser.learn || !this.browser.script) {
      throw new Error('not a learning session — start it with --learn to record a flow');
    }
    // THIS take only — a session dir that survived a crash or a container
    // restart must not blend the killed take into the exported flow.
    const entries = this.browser.script.entriesThisTake();
    // Started first so it overlaps the export and the browser close rather
    // than following them; `stop` drains it (see ADVISORY_DRAIN_MS).
    this.shadowTriage(entries);
    const prior = this.browser.script.priorEntries;
    const firstGoto = entries.find((e) => e.k === 'step' && e.tool === 'goto');
    const startUrl =
      (firstGoto && 'args' in firstGoto ? String(firstGoto.args.url ?? '') : '') ||
      entries.find((e): e is Extract<typeof e, { k: 'instruction' }> => e.k === 'instruction' && Boolean(e.url))?.url ||
      '';
    const origin = startUrl ? originOf(startUrl) : null;
    if (!origin || !startUrl) throw new Error('could not determine the session start url — was anything opened?');
    const store = this.browser.learn;
    // ONE definition of "what a zero-model replay republishes", shared by the
    // flow builder (which decides what may become a reference) and the linter
    // (which reports what still did). A step's pin may be the HEAD of a
    // segment chain whose later segment does the reading, so the whole chain
    // counts.
    const publishedOutputsOf = (id: string): string[] | null => {
      const sk = store.get(id);
      if (!sk) return null;
      const chain = sk.seq ? store.list(sk.origin).filter((s) => s.seq?.chain === sk.seq!.chain) : [sk];
      return chain.flatMap((s) => publishedOutputs(s, chain));
    };
    // Post-session relabel: one smart-model pass over the finished session's
    // value names, BEFORE buildFlow mints any {{step.name}} reference. Session
    // end is the only moment naming can use hindsight — which values later
    // instructions actually consumed — and renaming is value-keyed, so nothing
    // banked can be lost; see relabel.ts. Best-effort: a failed call exports
    // the flow with the names it already has. Instruction order in this take
    // matches the ledger's i<N> because a take begins with the daemon.
    try {
      const cases = relabelCases(entries);
      if (cases.length) {
        // Time-boxed: this runs inside `stop`, whose caller is waiting. A
        // slow model costs a bounded wait and the flow exports with the names
        // it has; it must never cost the export (see the CLI's stop timeout,
        // 150s with --save-flow). 30s proved too tight (fwod28 aborted on
        // both outings), and 75s still lost fwod29-n1 — the un-pinned call
        // itself takes ~4s, so what 75s cannot absorb is ONE 429 whose
        // Retry-After hint runs to 65s. 100s covers a full rate-limit wait
        // plus the retry.
        const relabelStarted = Date.now();
        const { plan, dropped } = await requestRelabelPlan(this.recoveryProvider(), cases, {
          signal: AbortSignal.timeout(100_000),
        });
        // Instrumented after fwgr19-n1 aborted with the call still pending:
        // the duration says whether the fix (effort: 'low' in relabel.ts)
        // holds or the pass is drifting back toward the timebox.
        console.error(`[relabel] plan returned in ${Date.now() - relabelStarted}ms (${cases.length} case(s))`);
        if (dropped.length) console.error(`[relabel] dropped ${dropped.length} unsafe rename(s): ${dropped.join('; ')}`);
        // Leave a trace even when nothing is renamed: fwod27's script showed
        // zero `relabel` fields and could not say whether the pass proposed
        // nothing or never ran — this daemon's stderr goes nowhere.
        const emptyTrace = (): void => {
          const last = [...entries].reverse().find((e) => e.k === 'report' && e.status === 'success');
          if (last && last.k === 'report') {
            last.relabel = {};
            this.browser.script?.persist();
          }
        };
        if (!plan.size) emptyTrace();
        if (plan.size) {
          const applied = this.applyRenamePlan(plan, entries, store);
          console.error(`[relabel] renamed ${applied} value(s) across ${plan.size} instruction(s)`);
          // A plan whose every rename missed its report (validator survivors
          // that matched no existing key) writes no per-report trace at all —
          // fwrd38-n1's silence. Ran-but-changed-nothing must still say so.
          if (applied === 0) emptyTrace();
        }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`[relabel] skipped: ${message}`);
      const last = [...entries].reverse().find((e) => e.k === 'report' && e.status === 'success');
      if (last && last.k === 'report') {
        last.relabel = { '(error)': message.slice(0, 120) };
        this.browser.script.persist();
      }
    }
    // A report KEY carrying this run's own value is renamed, not warned about
    // (relabel.ts runValueKeyRenames, repairdesk fwrd86 `list_row_RD-1015`).
    // Deterministic, after the model's pass so it sees the final names, and
    // before buildFlow so every reference is minted under the new one. The
    // run's values by provenance: text mints, url ids the ledger banked from
    // a url position, and the declared vars.
    const runValueKeys = runValueKeyRenames(entries, [
      ...textMints(entries),
      ...this.ledger
        .all()
        .filter((e) => (e.binding.from === 'url' && e.kind === 'identifier' && !e.positional) || e.binding.from === 'var')
        .map((e) => e.value),
    ]);
    if (runValueKeys.size) {
      const renamed = this.applyRenamePlan(runValueKeys, entries, store);
      console.error(`[relabel] renamed ${renamed} report key(s) carrying a value this run made`);
    }
    const exportFactRows: ValueShadowRow[] = [];
    let flow = buildFlow(entries, {
      name,
      origin,
      startUrl,
      vars: this.state.vars,
      session: this.opts.session,
      model: this.provider().model,
      bind: (id, instr) => {
        const sk = store.get(id);
        return sk ? bindSkill(sk, instr, this.knownValues()) : null;
      },
      // Each slot's recorded origin, so a url id an earlier step minted is
      // referenced by origin at any length (flow.ts originRef, fwsi3).
      origins: (id) => {
        const sk = store.get(id);
        return sk ? Object.fromEntries(Object.entries(sk.params).flatMap(([k, p]) => (p.binding ? [[k, p.binding]] : []))) : null;
      },
      // The pinned skill itself: the export binds its slots against the
      // referenced instruction too (threadStepParams, fwod85).
      pinned: (id) => store.get(id) ?? null,
      // Empty for a fresh recording. Populated when this export follows a run
      // of an existing flow (runFlow seeds the ledger), which is exactly when
      // there is a second run's worth of evidence to build on.
      runSpecific: this.runSpecific,
      // SITE FACTS stage 1: a reliable `route.path` identity position mints a url reference on the first run.
      facts: factStoreFor(store.dir).snapshot(origin),
      // SITE FACTS stage 4: the export's `facts.seed` / `facts.role` rows, batched below.
      onFactRow: (row) => exportFactRows.push(row),
    });
    // Written once, deduped as the value observer's writeRows dedupes. Rows
    // only: they never change the flow.
    {
      const seen = new Set<string>();
      const rows = exportFactRows.filter((r) => {
        const id = JSON.stringify([r.rule, r.step, r.fact, r.heuristic, r.evidence]);
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
      });
      writeShadow(store.dir, { session: this.valueFacts()?.session ?? this.opts.session, instruction: '' }, rows);
    }
    if (!flow || !flow.steps.length) throw new Error('nothing to export — no successful instruction was recorded');
    // The browser this session recorded in: replay and the compiled artifact
    // run the flow in it (execution/browser.ts BrowserProfile).
    flow.browser = this.browser.profile;
    // Before anything is written. The first cut of this ran after saveFlow,
    // so a "refused" export still left a usable flow on disk and the next run
    // replayed it regardless — a gate that refuses to REPORT is not a gate.
    // Export knows more than compile did. `ticket-link-t15` is welded out of
    // a value the ticket-CREATING instruction minted, so while that
    // instruction compiled, nothing had banked t15 and `stranded` could not
    // see it — the ledger only learns it when a later instruction lands on
    // that url. By export it is known, so apply the same provenance rule with
    // the knowledge that arrived late, and refuse only what survives it.
    //
    // Deleting HERE and not at compile is the whole distinction: this is
    // provenance (the ledger knows the run made the value), never a guess
    // from the token's shape. A shape guess only ever demotes — see
    // `bookmarked` — and observation settles it.
    const stripped = this.stripLeakedCandidates(flow, store);
    // The same provenance rule outside locators (ledger.ts slotKnownRunValues):
    // fwod47 exported s_010d93 with a goal marker naming the recording's
    // `&id=21` and report templates quoting `id=44`, all listed as KNOWN run
    // values and left in place. Slotted where a bound param carries the value,
    // dropped otherwise.
    // …and a record number the run minted as page text and then named the
    // record by, which the ledger banked on shape alone (flow.ts textMints,
    // repairdesk fwrd85 02-create's goal marker "RD-1015").
    const mintedText = new Set(textMints(entries));
    const slotted: string[] = [];
    for (const sk of this.sessionSkills(flow, store)) {
      let changes: string[] = [];
      store.update(sk.id, (cur) => {
        const r = slotKnownRunValues(cur, this.ledger, mintedText);
        changes = r?.changes ?? [];
        return r ? r.skill : null;
      });
      for (const c of changes) slotted.push(`${sk.id}.${c}`);
    }
    // What survives the strip and is still fatal poisons the STEPS that
    // replay it, not the recording. This used to throw and write the whole
    // flow to `.rejected.json`: one leaked locator voided every other step,
    // and the poisoned skill stayed in the store, still matchable by the next
    // instruction on that page. Now each poisoned skill is demoted — which
    // takes it out of candidate selection everywhere (learn.ts, replay.ts) —
    // and every step that replays it is unpinned the way `rerecord` unpins
    // one. The flow exports; the damage is contained to where it is.
    // Only skills carry locators (a flow has none of its own), so a fatal
    // leak is always in one — scanning per skill keeps the attribution exact.
    const poisoned = new Map<string, string[]>();
    for (const sk of this.sessionSkills(flow, store)) {
      const leaks = scanForLeaks(sk, this.ledger, sk.id).filter(fatal);
      if (leaks.length) poisoned.set(sk.id, describeLeaks(leaks).split('\n').map((l) => l.trim()));
    }
    const sealed = quarantineLeakedSteps(flow, store.list(flow.origin), poisoned);
    for (const id of poisoned.keys()) {
      // A transaction rather than read-then-write: quarantining runs while
      // replays may be recording outcomes against the very procedure being
      // demoted, and this must not overwrite their counters with the ones it
      // read a moment ago.
      store.update(id, (sk) => (sk.status === 'demoted' ? null : { ...sk, status: 'demoted' }));
    }
    flow = sealed.flow;
    // Every reference needs a live source (flow.ts liveReadsFor): a value a
    // later step references that the producing skill does not read gets a
    // read for the line the recording showed it on, appended to the LAST
    // segment of the chain — the page the instruction ended on. Only a skill
    // THIS session compiled: an earlier run's procedure is not ours to
    // rewrite (see sessionSkills). Before the lint, so it sees the output as
    // published.
    const readsAdded: string[] = [];
    // No length floor, unlike stripLeakedCandidates: skipping a read only
    // costs a recovery turn, and Kanboard's task ids are one digit.
    const runIds = this.ledger.all().filter((e) => e.kind === 'identifier').map((e) => e.value);
    const runValue = (value: string): boolean => this.runSpecific(value) || stranded({ kind: 'text', text: value }, runIds);
    for (const live of liveReadsFor(entries, flow, publishedOutputsOf, runValue)) {
      const head = store.get(live.skill);
      if (!head) continue;
      const tail = head.seq
        ? (store.list(head.origin).filter((s) => s.seq?.chain === head.seq!.chain).sort((a, b) => a.seq!.index - b.seq!.index).pop() ?? head)
        : head;
      if (tail.provenance?.session !== this.opts.session) continue;
      const updated = store.update(tail.id, (sk) => {
        // The whole chain: the tail may publish a {{dN}} its head minted (fwec8).
        const chain = head.seq ? store.list(head.origin).filter((s) => s.seq?.chain === head.seq!.chain) : [sk];
        if (sk.status === 'demoted' || publishedOutputs(sk, chain).includes(live.output)) return null;
        return { ...sk, steps: [...sk.steps, live.read] };
      });
      if (!updated) continue;
      const line = `${live.stepId}: added a read for ${live.output} to ${tail.id} (${live.read.locators.target.map(candidateExpr).join(', ')}; seen on the ${live.source === 'start' ? "next instruction's start page" : "instruction's own page"})`;
      console.error(`[flow] ${line}`);
      readsAdded.push(line);
    }
    // What still has no live source is not advertised (flow.ts
    // pruneUnsourcedOutputs): fwod47's tier-A replays listed untaxed_amount,
    // total … as unreported on every run because the flow declared them and no
    // read could ever produce them. After the reads above, so a value that just
    // gained a read is kept.
    const pruned = pruneUnsourcedOutputs(flow, publishedOutputsOf);
    flow = pruned.flow;
    // On the FLOW, not just in this response's warnings (below): "this step
    // declared a value no replay can produce" is a fact about the recording,
    // and the session that learned it ends. kanboard fwkb17 pruned 01-open's
    // columns_left_to_right and both replays then scored 5/6 on that very
    // value, with nothing left on disk saying why. Record only — see
    // Flow.pruned for why this is not a compile refusal.
    if (pruned.dropped.length) flow = { ...flow, pruned: pruned.dropped };
    const file = saveFlow(flow);
    // Reference lint (case 4a): warn now, while re-recording is still cheap,
    // about any {{step.output}} only model recovery could re-observe. A step's
    // pin may be one segment of a chain whose LATER segment does the read, so
    // publishes() unions the whole chain.
    // …and the same walk names the segment a re-recorded read has to land in,
    // so the warning says `s_2df673` rather than "that procedure's last
    // segment" — the tail is exactly where liveReadsFor appends, above.
    const chainTailOf = (id: string): string | null => {
      const sk = store.get(id);
      if (!sk?.seq) return null;
      return store.list(sk.origin).filter((s) => s.seq?.chain === sk.seq!.chain).sort((a, b) => a.seq!.index - b.seq!.index).pop()?.id ?? null;
    };
    // …and the same walk says which of those dead references will REFUSE the
    // compile rather than cost a recovery turn: the ones the step's procedure
    // types or locates by. `ignorableRefs` is the daemon half of that rule
    // (its compile-time twin is emit.ts `usedSlot`); this is a third reader of
    // it, not a fourth copy — see ignorableRefs' own note about the two halves
    // staying tied. An unpinned step acts on nothing, and a pin whose chain is
    // not in the store cannot be asked, so both answer "no".
    const actsOnRef = (step: import('../skills/flow.js').FlowStep, ref: string): boolean => {
      const head = step.skill ? store.get(step.skill) : null;
      if (!head) return false;
      const refChain = head.seq ? store.list(head.origin).filter((s) => s.seq?.chain === head.seq!.chain) : [head];
      if (!refChain.length) return false;
      return !ignorableRefs([ref], step, refChain).includes(ref);
    };
    const warnings = [...lintFlowRefs(flow, publishedOutputsOf, actsOnRef), ...lintUnpublishedOutputs(flow, publishedOutputsOf, chainTailOf), ...lintUnboundParams(flow, (id) => store.get(id) ?? null)];
    // Phase 2 of PLAN-provenance: report anything of this run's that survived
    // into the flow. WARN for now — the ledger's coverage is what is being
    // measured, and a false alarm must not block an export.
    const leaks = this.leaksIn(flow, store);
    // A credential in the clear in the flow or its skills (FIX AH): loud. Compile
    // rewrites it to its marker (spec/index.ts withCredentialMarkers), but the
    // flow and its procedures on disk still carry it. Names only, never the value.
    const clear = literalCredentialsIn([flow, this.sessionSkills(flow, store)]);
    if (clear.length) {
      warnings.unshift(
        `warning: the flow or its skills carry the value of ${clear.join(', ')} in the clear — compile rewrites it to the marker, but the files on disk hold the value. Re-record the step(s) passing ${clear.map((n) => `{{env:${n}}}`).join(', ')} in single quotes, never $NAME`,
      );
    }
    // Two lists, because one buried the other: the values evidence says are
    // this run's (a var, an id= position, observed variance) in full, and the
    // shape-only rest — mostly page copy — as a count and a sample.
    const certain = leaks.filter(evidenced);
    const guessed = leaks.filter((l) => !evidenced(l));
    if (guessed.length) {
      warnings.unshift(`warning: ${guessed.length} other value(s) the run saw survived unslotted, judged by shape only (usually page copy; non-fatal):
${describeLeaks(guessed.slice(0, 5))}`);
    }
    if (certain.length) {
      warnings.unshift(`warning: ${certain.length} value(s) KNOWN to be this run's survived unslotted — a replay will act on or wait for the recording's value (non-fatal outside locators):
${describeLeaks(certain.slice(0, 30))}${certain.length > 30 ? `\n  … and ${certain.length - 30} more` : ''}`);
    }
    // Work the recording did that the flow does not contain. Loud, because a
    // flow missing its create step is unusable and looks fine until a replay
    // runs against a clean app.
    for (const w of staleInstructionIds(entries, flow).reverse()) warnings.unshift(`warning: ${w}`);
    for (const m of unbankedMutations(entries).reverse()) warnings.unshift(`warning: ${m}`);
    // Steps whose instruction asked for a change the recording never made
    // (buildFlow's noop-step check). These ride ON the flow file as well, so
    // compile can raise them again long after this session is gone — the
    // saveFlow above already wrote them. Printing them here is what makes
    // re-recording cheap: it costs one instruction now and a failed replay
    // plus a repair sweep later (fwod34 08-open).
    for (const w of (flow.warnings ?? []).slice().reverse()) warnings.unshift(`warning: ${w}`);
    for (const w of flow.warnings ?? []) console.error(`[flow] ${w}`);
    const adopted = flow.steps.filter((s) => s.adopted);
    if (adopted.length) {
      warnings.unshift(
        `note: ${adopted.length} step(s) adopted from non-success instruction(s) whose work the session continued from ` +
          `(${adopted.map((s) => s.id).join(', ')}) — they replay model-first with doubled budget, and a non-success there does not halt the flow`,
      );
    }
    for (const line of readsAdded.slice().reverse()) warnings.unshift(`note: ${line}`);
    for (const d of pruned.dropped.slice().reverse()) {
      // An output the instruction explicitly asked to report is never pruned
      // quietly (fwod82 02-create's untaxed_amount): a warning names it,
      // because every replay will now claim the step without the fact.
      const instruction = flow.steps.find((st) => st.id === d.stepId)?.instruction ?? '';
      const asked = askedOutputs(instruction, d.outputs);
      const rest = d.outputs.filter((o) => !asked.includes(o));
      if (rest.length) warnings.unshift(`note: ${d.stepId} no longer publishes ${rest.join(', ')} — no replay reads ${rest.length === 1 ? 'it' : 'them'} from the page and the recording showed no line to read`);
      if (asked.length) {
        warnings.unshift(
          `warning: ${d.stepId}'s instruction asks to report ${asked.join(', ')}, and no replay can publish ${asked.length === 1 ? 'it' : 'them'}: ` +
            `nothing in its procedure reads ${asked.length === 1 ? 'it' : 'them'} from the page, so export dropped ${asked.length === 1 ? 'it' : 'them'} — re-record the step so the value is read, not only reported`,
        );
      }
    }
    // …nor kept as a recorded literal no read supports (fwgt10 01-open's
    // open_issue_titles): a replay publishes it only when the page it ends on
    // shows that exact text, so it is as good as dropped. See literalOnlyAsks.
    for (const step of flow.steps.slice().reverse()) {
      if (!step.skill || step.adopted) continue;
      const pinned = store.get(step.skill);
      if (!pinned) continue;
      const chain = pinned.seq ? store.list(pinned.origin).filter((s) => s.seq?.chain === pinned.seq!.chain).sort((a, b) => a.seq!.index - b.seq!.index) : [pinned];
      const literal = literalOnlyAsks(step.instruction, step.outputs, chain);
      if (literal.length) {
        warnings.unshift(
          `warning: ${step.id}'s instruction asks to report ${literal.join(', ')}, and only a recorded literal backs ${literal.length === 1 ? 'it' : 'them'}: ` +
            `no read in its procedure publishes ${literal.length === 1 ? 'it' : 'them'}, so a replay reports ${literal.length === 1 ? 'it' : 'them'} only if the page it ends on shows that exact text — re-record the step so the value is read where it is shown`,
        );
      }
    }
    if (slotted.length) warnings.unshift(`note: ${slotted.length} goal/report value(s) carrying a value this run made were slotted or dropped:\n${slotted.map((s) => `  ${s}`).join('\n')}`);
    if (stripped) warnings.unshift(`note: dropped ${stripped} locator candidate(s) carrying a value this run minted (known only by export time)`);
    // Loudest of all, so first: a quarantined step is the one thing in this
    // list that changes what `run` does. Each gets the command that fixes it.
    const orphans = [...poisoned.keys()].filter((id) => !sealed.quarantined.some((q) => q.skills.includes(id)));
    if (orphans.length) {
      warnings.unshift(`note: demoted ${orphans.length} unpinned skill(s) this session compiled with a record leak in a locator (${orphans.join(', ')}), so no later instruction can select them`);
    }
    for (const q of sealed.quarantined.slice().reverse()) {
      warnings.unshift(
        `error: ${q.step} needs re-recording — its procedure (${q.skills.join(', ')}) locates an element by a value this run made, ` +
          `so it was unpinned and its skill demoted; the rest of the flow exported normally. Fix: ${rerecordFix(file, q.step)}`,
      );
    }
    // The earlier take's ENTRIES are left out, but its browser was not: a
    // session's profile (cookies, a sign-in) outlives its daemon, so this take
    // began wherever that one stopped. fwen3-luna-n1's second take found the
    // first one's sign-in still live, and its recorded "sign in" opens with a
    // log-out no clean browser can replay. Said here, where the flow is made.
    if (prior) {
      warnings.unshift(
        `warning: ignored ${prior} entr${prior === 1 ? 'y' : 'ies'} from an earlier take in session '${this.opts.session}' — this flow covers only what this daemon recorded. ` +
          `That take's browser profile (cookies, any sign-in) was still this session's, so this recording may have started from a state a clean browser does not have; record under a new session name for a flow that starts clean`,
      );
    }
    return { path: file, name: flow.name, steps: flow.steps.length, vars: flow.vars, ...(warnings.length ? { warnings } : {}) };
  }

  /**
   * Replay a saved flow with no caller in the loop. Each step resolves its
   * {{var}}/{{step.output}} references, then runs through the normal escalating
   * instruction path — which itself tries the pinned skill first (Tier A/B),
   * repairs on the cheap model if the page drifted, and escalates on blocked.
   * The flow halts at the first step that ends non-success, returning the
   * per-step report so a caller can be brought back in to continue.
   */
  private async runFlow(
    name: string,
    varsIn: Record<string, string>,
    opts: {
      maxTurns: number;
      timeoutMs: number;
      turnTimeoutMs?: number;
      provider: Provider;
      fallback: Provider | null;
      recovery: Provider;
      signal: AbortSignal;
      progress: (m: string) => void;
    },
  ): Promise<unknown> {
    const loaded = loadFlowFile(name);
    if (!loaded) throw new Error(`no flow "${name}" (looked in the flows dir and as a path)`);
    // Written back to the file it came from — never to flowsDir()/<flow.name>,
    // which for a flow run by path or under a copied filename is a DIFFERENT
    // flow whose pins and evidence this run would overwrite.
    const { flow, file: flowFile } = loaded;
    const missingVars = flow.vars.filter((v) => !(v in varsIn));
    if (missingVars.length) throw new Error(`flow "${flow.name}" needs --var for: ${missingVars.join(', ')}`);

    // Each pinned step's params threaded against its own instruction — the
    // same threadStepParams the compiled artifact is built through (spec ir),
    // so a flow written before the export threaded them (fwod85's 05-open: v9
    // a truncated literal, v10 absent) runs the same on both sides.
    for (const step of flow.steps) {
      const pinned = step.skill ? this.browser.learn?.get(step.skill) : null;
      const threaded = threadStepParams(step, pinned);
      if (threaded.params && threaded.params !== step.params && (Object.keys(threaded.rebound).length || Object.keys(threaded.filled).length)) {
        step.params = threaded.params;
        for (const w of threaded.warnings) opts.progress(`[flow ${flow.name}] ${w}`);
      }
    }

    // Hand the ledger the values earlier runs of THIS flow watched CHANGE,
    // before it banks anything. From here on each is kinded an identifier
    // whatever its characters, so the leak guards stop asking `looksLikeId` a
    // question it was never able to answer. Empty on a flow that has only
    // ever run once, which is the design: run 1 proposes with shape, run 2
    // adds what it saw.
    const varying = varyingValues(flow);
    if (varying.size) {
      this.ledger.seedVariance(varying);
      opts.progress(`[flow ${flow.name}] ${varying.size} value(s) earlier runs demonstrated are run-specific`);
    }

    // The run's own values, banked as a recording banks them (the vars now,
    // each step's minted url ids and reported values as it finishes). Without
    // them the re-pin guard below scanned against an empty ledger: fwod45-n2's
    // recovery learned `goto …&id=22` (the order n2's 02-create had just made),
    // it was pinned, compiled, and every later run navigated to a deleted record.
    for (const [varName, value] of Object.entries(varsIn)) this.ledger.add(value, { from: 'var', name: varName }, { vouched: true });
    // Site facts: a flow run is its own session (a soft fact needs two).
    this.valueFacts()?.beginSession(`${this.opts.session}/${flow.name}@${new Date().toISOString()}`);
    this.shareCredentialFacts(flow.startUrl);
    // The browser the flow was recorded in (Flow.browser; a flow saved before
    // profiles were stored was recorded at the default). Resized to it when a
    // running session is in another window; anything fixed at launch is said.
    const browserMismatch = await this.browser.alignTo(flow.browser ?? DEFAULT_BROWSER_PROFILE).catch(() => null);
    if (browserMismatch) opts.progress(`[flow ${flow.name}] warning: ${browserMismatch}`);
    const page = await this.browser.getPage();
    await page.goto(flow.startUrl, { waitUntil: 'load', timeout: 30_000 }).catch(() => {});
    // `load` fires before a client-rendered app has painted, and the first
    // step's precondition (fingerprint, identity text) is judged right after.
    await waitForContent(page).catch(() => {});
    // …and content is not the end of routing: a signed-out visitor is sent to
    // the login route only once the app has asked who is signed in. Shared
    // with the compiled artifact (startPageSettled, fwrd78).
    await startPageSettled(page).catch(() => {});
    this.browser.script?.commit(await this.browser.script.prepare(page, 'goto', { url: flow.startUrl }).catch(() => null), 'ok');

    const screenshotDir = path.join(ensureSessionDir(this.opts.session), 'screenshots');
    const outputs: Record<string, Record<string, string>> = {};
    // Which url.* outputs of each step a LATER step consumes — the capture
    // below waits (bounded) for those to appear in the URL. See
    // consumedUrlOutputs for the SPA-updates-the-url-late failure this closes.
    const wantedUrlOuts = consumedUrlOutputs(flow.steps);
    const stepResults: FlowStepResult[] = [];
    const driftTickets: DriftTicket[] = [];
    const started = Date.now();
    // Inner-model spend across the whole flow run. A pure tier-A replay is
    // genuinely zero; recovery steps are not, and reporting them as free
    // overstated the record-once/replay-many economics.
    const usage = { promptTokens: 0, completionTokens: 0, cachedTokens: 0 };
    // Per-model split of the same spend, via SessionState's ledger: cheap-first
    // recoveries (route-by-cause) must not be priced at the strong model's
    // rate, or the routing win is invisible in the bench.
    const usageBefore = JSON.parse(JSON.stringify(this.state.usageByModel)) as typeof this.state.usageByModel;
    let halted = false;
    /** Adoptions decided this run, before the write-back — see the repin gate. */
    const pendingPins = new Map<string, string>();
    /** Adopted steps that recovered cleanly this run and should shed `adopted`. */
    const graduated = new Set<string>();
    /** Steps whose output evidence this run changed, for the write-back below. */
    let evidenceChanged = 0;
    /** Url values this run watched vary, newly banked on a step (see FlowStep.urlVariance). */
    let varianceNoted = 0;
    /**
     * Which flow step ran under which ledger index THIS run (`i3` → 03-open).
     * A skill compiled from a recovery binds its slots by ledger origin
     * (`output:i3:tag_chip_text`), a spelling no flow reference can name; the
     * re-pin gate (remapParams) turns it into `{{03-open.tag_chip_text}}`
     * through this map, when 03-open publishes that output. Recorded as the
     * steps run rather than computed from position: an already-satisfied step
     * consumes no index.
     */
    const ledgerSteps = new Map<string, { id: string; outputs: readonly string[] }>();

    /**
     * Pin a re-pin decision onto a step: its slots bound by ORIGIN (see
     * remapParams below), the synthesized reads a later step needs added.
     * Null when a record-identifying slot has no origin to rebind from.
     * Shared by the in-loop decision and the end-of-run re-judgement.
     */
    const applyRepin = async (
      step: (typeof flow.steps)[number],
      candidate: Skill,
      decision: { skill: string; graduated: boolean },
      incumbent: string,
      evidence: Record<string, unknown>,
    ): Promise<{ skill: string; params: Record<string, string> } | null> => {
      // The new skill's slots are named and numbered its own way: bind
      // them by ORIGIN (see remapParams). A record-identifying slot with
      // no origin would replay as the learning run's literal — rpat2
      // named a live run's items after an earlier run that way — so
      // such a re-pin is refused and the incumbent keeps the step.
      // A skill another step already pins (a shared read-only check)
      // carries that step's flow bindings: inherit them for slots the
      // store recorded no origin for.
      const sibling = flow.steps.find((st) => st.id !== step.id && st.skill === candidate.id && st.params);
      // An origin is only an origin if this flow can name it: a slot bound
      // to `output:i2:…` records a ledger instruction index, not a step of
      // this flow, and nothing publishes `i2.*` (fwgr47). `ledgerSteps`
      // says which step ran as `i2` this run, so an index whose step
      // publishes the output is named after all; and a literal the step's
      // instruction states in plain words is the instruction's to supply,
      // whatever origin the recording happened to bank it under (fwgr50:
      // `bench` read at i3, stated by 04-open; the refused re-pin left the
      // flow on a superseded pin and the compile refused).
      const remap = remapParams(
        candidate,
        sibling?.params ?? {},
        flow.steps.map((st) => st.id),
        { instruction: step.instruction, ledgerSteps, self: step.id },
      );
      if (remap.unbound.length) {
        opts.progress(`[flow ${flow.name}] ${step.id}: not re-pinning ${candidate.id} — slot(s) ${remap.unbound.join(', ')} identify the record but carry no origin to rebind from`);
        return null;
      }
      pendingPins.set(step.id, decision.skill);
      // The pin now names a skill a recovery compiled, which carries
      // only the reads the model issued: every value a LATER step
      // references gets a synthesized read on the chain's tail, as the
      // export gives a recording's skill (flow.ts liveReadsForRecovery).
      await this.readsForRepinned(flow, step, decision.skill, evidence, opts.progress);
      if (decision.graduated) {
        graduated.add(step.id);
        opts.progress(`[flow ${flow.name}] ${step.id}: adopted step graduated — pinned ${decision.skill} (${candidate.status}), shedding model-first replay`);
      } else if (incumbent !== 'validated' && incumbent !== 'provisional') {
        opts.progress(`[flow ${flow.name}] ${step.id}: pinned ${decision.skill} (${candidate.status}) — the step's pin was ${incumbent}`);
      }
      return { skill: decision.skill, params: remap.params };
    };
    /**
     * Re-pins refused ONLY because the candidate ends where the next step's
     * pin, as it stood then, does not start (pinEndsElsewhere). Re-judged after
     * the loop against the next step's pin as it stands at the END of the run,
     * this run's own re-pins included: fwsi9-n3's 04-report variant chain
     * s_9df3b0 replayed 14/14 and was refused against 05-open's s_72aa4e,
     * and 05-open was re-pinned to s_d005fc later in that same run.
     */
    const deferredPins: Array<{
      step: (typeof flow.steps)[number];
      candidate: Skill;
      decision: { skill: string; graduated: boolean };
      incumbent: string;
      evidence: Record<string, unknown>;
    }> = [];

    // Set by a step that recovered on the model: a recovery can end
    // "successfully" yet leave a blocking dialog open (rpod1-r2: an earlier
    // recovery left an email composer and an Edit dialog behind, and 06-open
    // paid 56 turns clearing debris its predecessor left). A clean tier-A
    // replay ends where the recording ended — at rest — so only a recovery
    // needs the boundary swept.
    let prevRecovered = false;
    /** The running step's url trail, for the url outputs it minted mid-step (FlowStep.urlRoutes, fwgh14). */
    let trail: ReturnType<typeof urlTrail> | null = null;

    for (const step of flow.steps) {
      trail?.stop();
      trail = null;
      if (opts.signal.aborted) {
        stepResults.push({ id: step.id, status: 'blocked', reason: 'run stopped', recovered: false });
        halted = true;
        break;
      }
      // Between-step hygiene: at a step boundary the page should be at rest, so
      // a still-open modal is debris from the previous step's recovery. Clear
      // it before this step's own skill replay so the debris is not charged to
      // this step. Gated on prevRecovered (nothing to sweep after a clean
      // replay) and bounded; uses the ARIA-standard modal signal, never an
      // app selector. In-skill dialogs are unaffected — this runs only at the
      // boundary, never mid-skill.
      if (prevRecovered) {
        try {
          if (!(await dismissBlockingDialogs(await this.browser.getPage()))) {
            opts.progress(`[flow ${flow.name}] ${step.id}: a blocking dialog from the previous step's recovery would not dismiss — proceeding, the step's own recovery will handle it`);
          }
        } catch {
          /* browser gone or overlay check failed — the step runs anyway */
        }
      }
      prevRecovered = false;
      // A step that minted a url output mid-step keeps its url trail from here
      // (FlowStep.urlRoutes; the artifact's step body keeps the same).
      if (step.urlRoutes) {
        try {
          trail = urlTrail(await this.browser.getPage());
        } catch {
          trail = null;
        }
      }
      const pinned = step.skill ? (this.browser.learn?.get(step.skill) ?? null) : null;
      // The pin's whole segment chain, computed once: a replay runs EVERY
      // segment with the same params, so both questions asked below — what
      // page vocabulary the procedure knows (recordedStandIn) and whether an
      // unresolved reference can change what it does (ignorableRefs) — are
      // questions about the chain, never about the head alone.
      const chain = pinned ? (pinned.seq && this.browser.learn ? this.browser.learn.list(pinned.origin).filter((s) => s.seq?.chain === pinned.seq!.chain) : [pinned]) : [];
      // A reference this run could not fill, whose RECORDED value the page is
      // showing right now, resolves to that value (recordedStandIn says which
      // values are safe; recordedValueShown looks). fwrd54: 06-change replayed
      // at tier A without reading `mark_ready_button`, and 07-edit — started on
      // the ticket page where "Mark Ready" stood — fell to model recovery on n2
      // and n3 for it. Banked in `outputs`, so later steps see it too. Before
      // the step runs, as the artifact's `needShown` asks it: a value that only
      // appears on the page the step itself navigates to is not looked for.
      //
      // EVERY unresolved reference is offered the rescue, including the ones
      // `ignorableRefs` would skip: "ignorable" answers one narrow question —
      // can this blank change what the pinned procedure DOES? — and a no there
      // is not a claim that the value is worthless. It is still the step's
      // wording, still banked for later steps, and still what a recovery would
      // otherwise have to go and find. (fwod49: the recorded product name was
      // standing on the page and would have filled the slot, but the ref was
      // skipped as ignorable and the value was never looked for.) What keeps
      // this safe is unchanged: recordedStandIn refuses anything but a value
      // the procedure uses as page vocabulary, and the page must be showing it.
      //
      // Never for an assertion step: its expected value has to come from this
      // run (execution/assert.ts statedIn). The recording's value, taken
      // because the page shows it, is the page agreeing with itself.
      if (pinned && step.kind !== 'assert') {
        const before = [...resolveInstruction(step, varsIn, outputs).missing, ...(resolveStepParams(step, varsIn, outputs)?.missing ?? [])];
        const runValues = Object.values(varsIn);
        for (const ref of new Set(before)) {
          const sid = ref.slice(0, ref.indexOf('.'));
          const out = ref.slice(ref.indexOf('.') + 1);
          const producer = flow.steps.find((s) => s.id === sid);
          const raw = producer?.recorded?.[out];
          const value = recordedStandIn(ref, step.params, chain, {
            recorded: typeof raw === 'string' ? raw : undefined,
            differed: (producer?.outputEvidence?.[out]?.differed ?? 0) > 0,
          });
          // This run's evidence the value is not furniture: an earlier run saw
          // it change, or it carries an identifier this run already banked.
          if (value === undefined || this.runSpecific(value) || this.ledger.runValuesIn(value).some((e) => e.kind === 'identifier')) continue;
          let shown = false;
          try {
            shown = await recordedValueShown(await this.browser.getPage(), value, runValues);
          } catch {
            /* browser gone — the reference stays unresolved */
          }
          if (!shown) continue;
          outputs[sid] = { ...(outputs[sid] ?? {}), [out]: value };
          opts.progress(`[flow ${flow.name}] ${step.id}: resolved {{${ref}}} to its recorded value ${JSON.stringify(value)}, shown on the page`);
        }
      }
      const { text, missing } = resolveInstruction(step, varsIn, outputs);
      const bound = resolveStepParams(step, varsIn, outputs);
      // A reference that could not be threaded (an output an earlier step did
      // not read back live) does NOT halt the flow: the zero-model replay is
      // skipped and the step goes to recovery on the strong model, built from
      // what IS known (softResolve keeps the resolved title even when the id is
      // missing). Only a genuine failure there halts.
      // ...unless the pinned procedure cannot be affected by the reference at
      // all (see ignorableRefs): then the zero-model replay runs as pinned.
      // The whole CHAIN is the procedure — a slot the head never touches can
      // still be typed by a later segment (fwod56 s_4404a9) — so the chain
      // goes in, matching emit.ts's `usedSlot`.
      const allMissing = [...missing, ...(bound?.missing ?? [])];
      const ignorable = ignorableRefs(allMissing, step, chain);
      const blocking = allMissing.filter((r) => !ignorable.includes(r));
      if (allMissing.length && !blocking.length) opts.progress(`[flow ${flow.name}] ${step.id}: reference(s) ${ignorable.join(', ')} unresolved but unused by the pinned procedure — replaying as pinned`);
      const unresolved = blocking.length > 0;
      const recoveryText = unresolved ? softResolveInstruction(step, varsIn, outputs, flow) : text;
      opts.progress(`[flow ${flow.name}] ${step.id}: ${(unresolved ? recoveryText : text).slice(0, 80)}`);

      // AN ASSERTION STEP (FlowStep.kind 'assert') is decided here, ahead of
      // everything below, and none of it ever sees one: not the
      // already-satisfied shortcut (an assertion is never skipped), not the
      // candidate selection (its pin is the check, not a hint), not recovery,
      // learning, the re-pin or the read synthesis. Its pinned procedure is
      // replayed with no model, and a miss halts the flow (runAssertFlowStep,
      // step-verdict.ts runAssertStep).
      if (step.kind === 'assert') {
        this.instructionIndex += 1;
        this.ledger.beginInstruction(this.instructionIndex);
        ledgerSteps.set(`i${this.instructionIndex}`, { id: step.id, outputs: [] });
        const checked = await this.runAssertFlowStep(flow.name, step, {
          text,
          pinned,
          chain: [...chain].sort((a, b) => (a.seq?.index ?? 0) - (b.seq?.index ?? 0)),
          params: bound?.params ?? null,
          unresolved: blocking,
          screenshotDir,
          signal: opts.signal,
          progress: opts.progress,
        });
        outputs[step.id] = {};
        stepResults.push(checked.result);
        driftTickets.push(...checked.tickets);
        if (checked.result.status !== 'success') {
          halted = true;
          break;
        }
        continue;
      }

      // Already satisfied? Before anything runs — before the zero-model replay
      // and long before the model — ask whether this record is ALREADY in the
      // state this step exists to produce. fwod34 is why: 06-open's recording
      // struggled to cancel an order, so the orchestrator added 08-open to
      // cancel it again; on replay 06's skill cancels cleanly and 08 then
      // failed looking for a Cancel button that no longer exists. A retry step
      // should be harmless, not fatal.
      //
      // Deliberately NOT gated on the skill's status: a demoted pin is exactly
      // the skill this rescues. The gate that matters is the evidence —
      // identity AND goal both visible (see goalSatisfied) — and bound params,
      // since an unbound marker proves nothing about this run's record.
      // The goal lives on the LAST segment of a chain (the one that finishes
      // the work); identity is the head's, which is where a replay would start.
      const tail = pinned?.seq && this.browser.learn
        ? (this.browser.learn.list(pinned.origin).filter((s) => s.seq?.chain === pinned.seq!.chain).sort((a, b) => (a.seq!.index - b.seq!.index)).pop() ?? pinned)
        : pinned;
      if (pinned && tail?.goal?.requireText?.length && bound && !bound.missing.length) {
        let done: { satisfied: boolean; shown: string[] } = { satisfied: false, shown: [] };
        try {
          done = await goalSatisfied(await this.browser.getPage(), { preconditions: pinned.preconditions, goal: tail.goal, params: pinned.params }, bound.params);
        } catch {
          /* browser gone or capture failed — fall through to the normal path */
        }
        // Strict delta rule (execution/delta.ts rule 3): goal text that names no
        // value of this run may have been on the page before the run — every
        // such skip on record was a false pass (fwgr39/50, fwod74, fwrd69). The
        // step replays instead; a retry whose work is truly done falls back.
        if (done.satisfied && !goalNamesRunValue(tail.goal.requireText, bound.params, runSlotsOf(pinned.params, tail.params), runIdsOf(bound.params, pinned.params, tail.params))) {
          opts.progress(`[flow ${flow.name}] ${step.id}: page shows ${done.shown.map((x) => JSON.stringify(x)).join(', ')}, but that names no value of this run — replaying rather than skipping`);
          done = { satisfied: false, shown: [] };
        }
        if (done.satisfied) {
          const idTexts = (pinned.preconditions.requireText ?? []).map((m) => fillParams(m, bound.params));
          const values: Record<string, string> = {};
          // The read-backs never run, so the template stands in for them —
          // through the shared rule, on the page just judged satisfied. A
          // recorded literal counts here (`literal`: the goal's own "Cancelled"
          // is what later steps expect), but only where this page shows it:
          // filled blind, it published the recording's figures and dates as
          // this run's (fwrd86's "Created: 2026-09-23" is the replay-path twin).
          // The artifact's satisfiedGuard asks the same.
          let pageShown: string[] | null = null;
          try {
            pageShown = await shownForReport(await this.browser.getPage());
          } catch {
            /* browser gone — nothing observed, nothing published */
          }
          const consumed = new Set(consumedReportedOutputs(flow.steps, step.id));
          const referenced: Record<string, string> = {};
          for (const [k, v] of Object.entries(tail.reportTemplate?.values ?? {})) {
            // Nothing ran, so nothing was typed or read: a param-only value stands
            // on this page alone (round 60, fwgt11), as the artifact's guard asks it.
            const kept = templateValue(v, bound.params, pageShown, { literal: true, given: { typed: [], live: [] } });
            if (kept !== null) values[k] = kept;
            // A consumed value the page does not show still gives a later
            // step its one slot (referenceValue), as on the replay path.
            else if (consumed.has(k)) {
              const ref = referenceValue(v, bound.params, pageShown, { literal: true });
              if (ref !== null) referenced[k] = ref;
            }
          }
          const shown = done.shown.map((s) => JSON.stringify(s)).join(', ');
          opts.progress(`[flow ${flow.name}] ${step.id}: already satisfied — page shows ${shown} for ${idTexts.join(', ')}; nothing to do`);
          // Bank outputs exactly as a replayed step does, so a later step's
          // {{step.output}} reference threads through a step that ran nothing.
          const stepOutputs: Record<string, string> = { ...referenced, ...values };
          try {
            const urlOuts = await captureUrlOutputs(await this.browser.getPage(), wantedUrlOuts.get(step.id), step.id, this.runSpecific, trail?.urls, step.urlRoutes);
            for (const [key, value] of Object.entries(urlOuts)) if (!(key in stepOutputs)) stepOutputs[key] = value;
          } catch {
            /* browser gone — nothing to bind */
          }
          outputs[step.id] = stepOutputs;
          stepResults.push({
            id: step.id,
            status: 'success',
            summary: `already satisfied: page shows ${done.shown.join(', ')}`,
            values,
            tier: 'A',
            satisfied: true,
            replayed: null,
            repaired: false,
            turns: 0,
            recovered: false,
          });
          // No learning call, no re-pin, no drift ticket: nothing happened, so
          // there is nothing to learn from and no evidence about the pin.
          continue;
        }
      }

      const mark = this.browser.script?.mark() ?? 0;
      this.instructionIndex += 1;
      this.ledger.beginInstruction(this.instructionIndex);
      const ledgerStep = `i${this.instructionIndex}`;
      ledgerSteps.set(ledgerStep, { id: step.id, outputs: step.outputs });
      // Zero-model first: replay the step's pinned skill directly, binding its
      // params from the flow's stored bindings (robust to reworded steps)
      // rather than re-deriving them from the instruction text.
      // A throw here (the browser died mid-replay) must not discard the steps
      // that DID complete: it becomes a fallback reason, and the recovery's
      // own guard below turns a dead browser into a halted flowrun.
      // `Daemon['replayDirect']`, not `typeof this.replayDirect`: a type query
      // on `this` inside a loop body that can `continue` (the already-satisfied
      // path below) stops resolving.
      const direct: Awaited<ReturnType<Daemon['replayDirect']>> = step.skill && !unresolved
        ? await this.replayDirect(text, screenshotDir, opts.signal, opts.progress, { id: step.skill, params: bound?.params }).catch((err: unknown) => ({
            why: `replay threw before completing: ${(err instanceof Error ? err.message : String(err)).slice(0, 200)}`,
          }))
        : {};
      // A url position this replay watched hold a value the recording did not.
      // Banked NOW, before anything judges whether the step succeeded: variance
      // is an observation about the environment, not about the step, and the
      // run that makes it is often the run that then stops on it (fwgr41-n2 saw
      // the dashboard uid change at 06-find's step 6 and stopped at step 7,
      // where the recorded uid no longer existed — and n3 was left guessing the
      // uid's shape all over again). Seeded into this run's ledger so what it
      // banks from here on is kinded by evidence, and written onto the step so
      // the NEXT run starts with it (flow.ts FlowStep.urlVariance).
      if (direct.urlVariance?.length) {
        this.ledger.seedVariance(direct.urlVariance);
        const fresh = direct.urlVariance.filter((v) => !(step.urlVariance ?? []).includes(v));
        if (fresh.length) {
          step.urlVariance = [...(step.urlVariance ?? []), ...fresh];
          varianceNoted += fresh.length;
          opts.progress(`[flow ${flow.name}] ${step.id}: url position(s) varied from the recording — ${fresh.join(', ')} banked as run-specific`);
        }
      }
      // The recovery's resume point: everything recorded past this mark is
      // what the model had to do AFTER the pinned procedure stopped. Compared
      // with `mark` (taken before the replay) it separates the replay's own
      // gestures from the repair's — which is what says whether the stop cost
      // this step anything. See `harmlessStop` below.
      const replayMark = this.browser.script?.mark() ?? mark;
      let result: InstructionResult;
      let recovered = false;
      // Why this step could not run without the model, in the step result and
      // the drift ticket. Without it every fallback looks the same from the
      // outside and the cause has to be guessed from the store.
      const fellBack = unresolved
        ? `unresolved reference(s): ${[...missing, ...(bound?.missing ?? [])].join(', ')}`
        : !step.skill
          ? 'the flow step has no pinned skill'
          : (direct.why ?? 'no reason recorded');
      if (direct.done) {
        result = direct.done;
      } else {
        opts.progress(`[flow ${flow.name}] ${step.id}: falling back to the model — ${fellBack}`);
        // All recovery causes run cheap-first with the strong model as
        // escalation-on-blocked (see recoveryRoute): the fwrd4l sweep showed
        // the session model rescuing replay-failed steps too, at a fraction
        // of the strong tier's rate; the cause label still names why.
        recovered = true;
        // Wrong record, not wrong procedure: every skill refused because the
        // open page belongs to a different record of the same template. A
        // model handed that page repairs the step where it stands — fwrd8-n2
        // added both parts, edited and archived a SEED ticket and reported
        // success. Put the browser back on the flow's start page so recovery
        // has to navigate to the record the instruction names.
        let resetNote = '';
        if (direct.wrongRecord) {
          opts.progress(`[flow ${flow.name}] ${step.id}: ${direct.wrongRecord}`);
          try {
            const page = await this.browser.getPage();
            await page.goto(flow.startUrl);
            resetNote = `\n\n[replay] The browser was showing a different record than this step needs (${direct.wrongRecord}). It has been returned to ${flow.startUrl} — navigate to the record this instruction names before doing anything else.`;
          } catch {
            resetNote = `\n\n[replay] The browser is showing a different record than this step needs (${direct.wrongRecord}). Navigate to the record this instruction names before doing anything else.`;
          }
        }
        // A soft-resolved instruction has BLANKS where its references were.
        // fwkb1-n3 is what an unguarded blank costs: "move the task into the
        // '' column" left the destination to the model's imagination, it
        // picked "Ready", moved the card there, verified ITS OWN choice and
        // reported success — a wrong outcome delivered confidently. Guessing
        // a detail (which button opens a form) is recovery working; guessing
        // the GOAL is not.
        const blankNote = unresolved
          ? `\n\n[replay] One or more details in this instruction could not be resolved: they appear blank or missing, or as the value ` +
            `the recording saw (marked as recorded). ` +
            `Work them out from the page when the goal itself is clear — but if a blank leaves the goal ambiguous ` +
            `(a destination, a target record, a value to set), STOP and report blocked instead of guessing.`
          : '';
        // Later steps address this step's findings BY NAME. A recovery's model
        // names its read-backs freely, and a name that is a different word
        // (`reference` for `ticket_reference`) is beyond the cosmetic aliasing
        // below — so say the names up front. Names only: a recorded value here
        // is one the model could copy, which would publish the recording's
        // record as this run's.
        const consumed = consumedReportedOutputs(flow.steps, step.id);
        const namesNote = consumed.length
          ? `\n\n[replay] Later steps use what this step finds. In your report's evidence.values, include each of these ` +
            `that you can observe on the page in THIS run, under exactly this name: ${consumed.join(', ')}. ` +
            `Read each from the page; never copy a value from this instruction or from memory. Omit any you cannot observe.`
          : '';
        const route = recoveryRoute(step, unresolved);
        const primary = route.easy ? opts.provider : opts.recovery;
        const escalation = route.easy && opts.recovery.model !== opts.provider.model ? opts.recovery : null;
        opts.progress(`[flow ${flow.name}] ${step.id}: ${route.cause} — recovering on ${primary.model}${escalation ? ` (escalates to ${escalation.model})` : ''}`);
        // An adopted step is known-hard: at record time it exhausted one full
        // budget on the cheap model AND one on the escalation. One budget will
        // not do it now either, so double it rather than replay the recorded
        // stall.
        const budget = step.adopted
          ? { maxTurns: opts.maxTurns * 2, timeoutMs: opts.timeoutMs * 2 }
          : { maxTurns: opts.maxTurns, timeoutMs: opts.timeoutMs };
        try {
          result = await runEscalatingInstruction(
            primary,
            escalation,
            this.browser,
            this.state,
            (direct.prelude ? `${recoveryText}

${direct.prelude}` : recoveryText) + blankNote + resetNote + namesNote,
            {
              maxTurns: budget.maxTurns,
              timeoutMs: budget.timeoutMs,
              ...(opts.turnTimeoutMs ? { turnTimeoutMs: opts.turnTimeoutMs } : {}),
              screenshotDir,
              signal: opts.signal,
              onProgress: opts.progress,
              // A step recorded with `do --output` (or re-recorded from one) holds this recovery to the
              // same keys: the agent is told them, asked once, and the step fails without them.
              ...(step.declaredOutputs?.length ? { declaredOutputs: step.declaredOutputs } : {}),
              // A part-way replay opened this step's recording group; the
              // recovery continues it rather than opening a second one.
              ...(direct.prelude ? { recordAs: { text, resume: true as const } } : {}),
            },
          );
        } catch (err) {
          // A hard infrastructure failure (LLM retries exhausted, browser
          // gone) must not throw away the whole flowrun: the runs that DID
          // complete, the priced usage, and the halt point are the result.
          // fwgr2-n2/n3 died this way on an OpenRouter 429 and left nothing.
          const message = err instanceof Error ? err.message : String(err);
          stepResults.push({ id: step.id, status: 'blocked', summary: `recovery failed before completing: ${message.slice(0, 300)}`, values: {}, tier: null, replayed: null, repaired: false, turns: 0, recovered: true, fellBack });
          halted = true;
          break;
        }
        if (direct.partial && result.skill) result.skill = { ...result.skill, ...direct.partial, listed: result.skill.listed };
      }
      // Success means the step did what it was asked (src/daemon/step-verdict.ts):
      // a recovery whose last gesture never went through (fwop10-n2 02-create),
      // or a zero-model replay that skipped the read of an output it declares
      // (fwsi7 05-open), is PARTIAL. Everything that TRUSTS a success — the
      // learning below (banking, the pin), the cross-run evidence, the passed
      // count — is handed `judged`, whose report says it failed; the step's
      // record keeps what the model reported, marked partial.
      const partial = partialReasons({
        reportStatus: result.report.status,
        recovered,
        unfinishedGesture: result.unfinishedGesture,
        skippedReads: result.skill?.skippedReads,
        // A report value withheld as given, not observed (round 60, fwgt11 07-add).
        given: result.skill?.given,
        declaredOutputs: step.outputs,
        values: result.report.evidence?.values ?? {},
        // Only an ASKED output's skipped read makes the step partial (fwec11 01-signin).
        instruction: step.instruction,
        // …asked by name, or named after the value the recording read (fwen6-luna-n2 02-find's seed_customer_1).
        recorded: step.recorded,
      });
      const judged: InstructionResult = partial.length ? { ...result, report: { ...result.report, status: 'failure' } } : result;
      for (const why of partial) opts.progress(`[flow ${flow.name}] ${step.id}: PARTIAL — ${why}`);
      // Learn from a repair so the flow's steps get cheaper over successive runs.
      let repinned;
      let repinParams: Record<string, string> | undefined;
      if (this.browser.learn) {
        const recoveryEntries = this.browser.script?.entriesSince(mark) ?? [];
        // What this step minted, banked BEFORE the re-pin guard asks.
        this.noteMintedIds(recoveryEntries, ledgerStep);
        // Did the stop cost this step anything? A pinned procedure that
        // stopped part-way is a strike in the store — two at the same step
        // demote it, and a demoted pin refuses the compile. But the step's own
        // outcome can prove the stop harmless: the instruction reported
        // success and NOTHING the repair did past the resume point changed
        // anything the run can account for, so the gesture the stop
        // interrupted was never redone — the page was already where the
        // procedure was trying to take it, and the stop was about this run's
        // gate, not about the procedure.
        // fwod49 is the cost of not knowing: two stops at step 1 of a skill
        // whose flow passed both times demoted it and refused the compile.
        // WHAT a gesture cost is observedChange's (src/execution/lifecycle.ts),
        // not a vocabulary of tool names: fwod51's 07-verify is a READ-ONLY
        // instruction whose recovery could only reach the record by clicking,
        // and `isMutatingAction('click')` struck the skill twice over a
        // navigation while both mutation logs were empty.
        // Every entry since `mark` is walked, so each gesture is judged
        // against the url it STARTED on (the replay's own entries establish
        // it); only what is past `replayMark` — the repair — is judged.
        const judgeFrom = Math.max(0, replayMark - mark);
        let urlWas: string | undefined;
        let costlyRepair = false;
        for (const [i, e] of recoveryEntries.entries()) {
          if (e.k === 'instruction') urlWas = e.url ?? urlWas;
          if (e.k !== 'step') continue;
          if (i >= judgeFrom && observedChange(e, urlWas)) costlyRepair = true;
          urlWas = e.diff?.url ?? urlWas;
        }
        const harmlessStop = recovered && judged.report.status === 'success' && !costlyRepair;
        if (harmlessStop && result.skill?.invoked && !result.skill.refused && result.skill.stepsReplayed < result.skill.stepsTotal) {
          opts.progress(
            `[flow ${flow.name}] ${step.id}: ${result.skill.invoked} stopped at step ${result.skill.stepsReplayed + 1}, but the step finished with nothing further changed — recorded as inconclusive, not a strike`,
          );
        }
        const learned = learnFromInstruction(this.browser.learn, {
          result: judged,
          // Never hand compile an instruction with unresolved {{ref}} markers:
          // they leak verbatim into the skill template (s_166633 carried a
          // literal "{{01-open.ticket_ref}}"), which no live instruction can
          // ever match. The soft-resolved text is what actually drove the run.
          instruction: unresolved ? recoveryText : text,
          entries: recoveryEntries,
          before: this.browser.script?.entries.slice(0, mark) ?? [],
          session: this.opts.session,
          model: opts.provider.model,
          harmlessStop,
          // The recovery's compile drops the replayed step that stopped it
          // (fwsi7-n3 02-create kept s_5dcb48's failed goto).
          recovery: true,
          // The ledger step this recovery banked its own url ids under: one
          // it minted inside the compiled span is derived, not a param bound
          // to this very step (compile.ts ownUrlMints, espocrm fwec1-n2).
          ownStep: ledgerStep,
          // Slot-by-policy inputs: this run's declared vars plus every url
          // provenance value minted so far, so a skill compiled from a repair
          // is generic across runs instead of baking in this run's ids.
          // Vars keyed `var:<name>`, as the ledger keys them (bindingKey): a
          // slot's `binding` is this key, and compile recognises a var — the
          // one origin supplied on every run — by that spelling.
          vars: {
            // The LEDGER's own spelling too (`url:<step>:<label>`): compile
            // slots a record id sitting in a later navigation's url by that
            // key, and a skill compiled here saw only the flow's spelling —
            // so fwgr41-n2's recovery welded its own dashboard uid into a
            // goto and n3 replayed onto a deleted dashboard.
            // …minus what THIS instruction reported. Those values were read by
            // the procedure being compiled, from the page it was already on:
            // outputs, not inputs. Slotting one binds a param to
            // `output:${ledgerStep}:…`, an origin no flow step id can name, so
            // remapParams below refuses the re-pin every run and an adopted
            // step can never graduate (fwod60 02-create, fwod61 03-create).
            // See withoutOwnOutputs for why url ids minted here are NOT dropped.
            ...withoutOwnOutputs(this.knownValues(), ledgerStep),
            ...Object.fromEntries(Object.entries(varsIn).map(([k, v]) => [`var:${k}`, v])),
            ...provenanceValues(outputs),
            ...referencedValues(step, outputs),
          },
        });
        // Learn from the harmless stop, not only forgive it. The stop above was
        // over a recorded expectation (stopGate), and the recovery has just
        // proved that expectation wrong for this app: the step had done its
        // work, the gate disagreed. Forgiven and left standing, it stopped
        // every later replay the same way — hsdx1's s_2731b5 at step 4 (a hide
        // line naming "Oct 5 {{*}} PM Edited by Admin User"), hsbs2's s_7db6d8
        // at step 5 (hide `textbox "Tag Name"`) — and the compiled spec, which
        // has no recovery, threw there. After recordOutcome, so the relaxation
        // restarts the stop streak the stop just extended. The store refuses
        // what the evidence does not reach (relaxExpectation).
        const gate = result.skill?.stopGate;
        if (harmlessStop && gate && result.skill?.invoked === gate.skill && !result.skill.refused && result.skill.stepsReplayed < result.skill.stepsTotal) {
          if (this.browser.learn.relaxExpectation(gate.skill, gate)) {
            const what = gate.kind === 'url' ? gate.pattern : gate.line;
            const more = (gate.lines?.length ?? 0) > 1 ? ` (+${gate.lines!.length - 1} more)` : '';
            opts.progress(`[flow ${flow.name}] ${step.id}: relaxed ${gate.skill} step ${gate.step} — ${gate.kind} ${JSON.stringify(what)}${more} stopped a replay the recovery proved harmless`);
          }
        }
        // A skill this recovery just compiled carries this run's values the
        // same way a recording's does, and the export-time strip never sees
        // it: fwod70-n2's 03-create recovery saved quotation S00022 and read
        // its heading back by that name, the skill graduated into the pin,
        // and every later run missed the heading's primary locator and fell
        // through to a CSS path (two drift lines in the compiled artifact).
        // Same rule as the export (stripLeakedCandidates): identifiers the
        // ledger knows this run made, and never an emptied chain.
        if (this.browser.learn && (learned?.compiled || learned?.merged || learned?.compiledAll?.length || learned?.whole)) {
          const strippedNow = this.stripLeakedCandidates(flow, this.browser.learn);
          if (strippedNow) opts.progress(`[flow ${flow.name}] ${step.id}: dropped ${strippedNow} locator candidate(s) carrying a value this run minted from the skill(s) this recovery compiled`);
        }
        // Whether the pin moves is decideRepin's call (see it for the
        // lifecycle and graduation rules). The pin is a hint, not an
        // authority: selection each run is by track record
        // (selectCandidates), so an unhealthy pin costs one refused/failed
        // attempt, not the step.
        const outcome = learned?.outcome;
        // Ownership gate (fwrd14l-n2: two steps re-pinned onto step 07's
        // READ-ONLY skill, replayed its read chain three times, mutated
        // nothing and reported success). Pending re-pins count as owned: the
        // write-back happens after the loop, so on the flow object alone this
        // run's own adoptions are invisible — fwrd16-n3 re-pinned 02-create
        // AND 10-open onto the same s_738ec0 in one pass.
        const owned = flow.steps.map((st) => ({ id: st.id, skill: pendingPins.get(st.id) ?? st.skill }));
        // The candidate is the stored skill this step replayed in full, else
        // the skill its successful recording compiled or merged into: a
        // recovery with no pin (fwod47-n2 03-add) or whose pin refused before
        // replaying (fwgr39-n3 04-open) has no replay outcome at all, and
        // gating on one left both steps unpinned after a clean recovery.
        // A repair that stored a tail variant also stored the whole recording
        // (learnFromInstruction `whole`): that, not the tail, is the step's
        // procedure (fwop2 01-signin).
        const compiledId = learned?.whole ?? learned?.compiled ?? learned?.merged;
        const compiledSkill = compiledId ? this.browser.learn.get(compiledId) : null;
        const compiled = compiledSkill ? { skill: compiledSkill.id, status: compiledSkill.status } : undefined;
        // A replayed skill the model drove past (more than MAX_STRAY_GESTURES_FOR_PIN
        // gestures after it) did not carry the step: the whole recording this
        // run compiled is the candidate, not the partial procedure (fwop15-cv).
        const stray = agentGesturesOutsideReplay(recoveryEntries);
        const carried = !(outcome?.ok && stray > MAX_STRAY_GESTURES_FOR_PIN);
        if (outcome?.ok && !carried && compiled) opts.progress(`[flow ${flow.name}] ${step.id}: ${outcome.skill} replayed in full but the model drove ${stray} gesture(s) beyond it — the whole recording ${compiled.skill} is the candidate`);
        const candidateId = outcome?.ok && carried ? outcome.skill : compiled?.skill;
        // The pin is a procedure, so its health is its chain's: a demoted
        // segment anywhere in it is what the compile will refuse (pinStatus).
        const incumbentSkill = step.skill ? this.browser.learn.get(step.skill) : null;
        // ...and a pin refused because the page is PAST its start — the record
        // it creates already exists (replayDirect pinPast) — is nothing to
        // keep: it will refuse the same page on every run the flow reaches it
        // on, and the compiled artifact, which runs the pin and nothing else,
        // fails there while the daemon quietly runs a sibling. fwod68's
        // 03-open was recorded as the rescue of a save that its graduated
        // 02-create now performs; the pin refused on n2 and n3, a read-only
        // sibling carried the step both times, and the artifact refused. The
        // step's mutating intent is spent on that page for the same reason,
        // so the read-only sibling may take the pin.
        const incumbent = direct.pinPast ? 'missing' : incumbentSkill ? pinStatus(this.browser.learn.list(incumbentSkill.origin), incumbentSkill) : 'missing';
        const intent = mutatingIntent(step.instruction) && !direct.pinPast ? 'mutating' : 'read-only';
        // ...and canAdoptPin is told the same: handed the refused pin as the
        // step's current procedure, its rule that a read-only skill never
        // replaces a mutating one compared fwod69's read-only sibling against
        // the very pin the page was past, and refused it (n2 recorded the
        // sibling, n3 replayed it at tier A, the pin never moved, the
        // artifact ran the pin and refused). A pin the page is past is not
        // the step's current procedure for that comparison either.
        const current = direct.pinPast ? undefined : step.skill;
        const adoptable = Boolean(candidateId && canAdoptPin(this.browser.learn, owned, step.id, current, candidateId, intent));
        // A candidate whose navigation targets carry an identifier this run
        // made would replay onto this run's record: one THIS step's recovery
        // minted (a url part first banked under this instruction), or one an
        // earlier step minted where evidence rather than shape says it is a
        // record (an `id=` position, a value earlier runs watched change) —
        // fwod45's `&id=22` was minted by 02-create and navigated to by
        // 04-open. A shape-only identifier from an earlier instruction is
        // still left alone: fwod19's odoo menu id looked minted and was an
        // app constant.
        const candidate = candidateId ? (this.browser.learn.get(candidateId) ?? null) : null;
        const mintedLeaks = candidate ? navigationLeaks(scanForLeaks(candidate, this.ledger, candidate.id), ledgerStep) : [];
        const repinInput: Parameters<typeof decideRepin>[0] = {
          step,
          reportStatus: judged.report.status,
          outcome,
          compiled,
          incumbent,
          stray,
          adoptable,
          mintedLeaks,
          startsElsewhere: candidateId ? pinStartsElsewhere(this.browser.learn, candidateId, instructionEntry(recoveryEntries)?.url) : null,
          endsElsewhere: candidateId ? pinEndsElsewhere(this.browser.learn, candidateId, flow.steps[flow.steps.findIndex((st) => st.id === step.id) + 1]?.skill) : null,
          failedStep: candidateId ? pinCarriesFailedStep(this.browser.learn, candidateId) : null,
        };
        const decision = decideRepin(repinInput);
        // Refusing the pin is not enough: replay selects candidates from the
        // store by track record, not only the pin. fwod46-n2's recovery
        // learned `goto …&id=22` (n2's own order), was not pinned, and n3
        // picked that skill anyway and navigated to the deleted record. A
        // navigation carrying an identifier this run made is the leak export
        // quarantines (quarantineLeakedSteps): demote it the same way, whatever
        // else decideRepin concluded.
        if (mintedLeaks.length && candidate) {
          this.browser.learn.update(candidate.id, (sk) => (sk.status === 'demoted' ? null : { ...sk, status: 'demoted' }));
          opts.progress(`[flow ${flow.name}] ${step.id}: demoted ${candidate.id} — its navigation carries an identifier this run made (${mintedLeaks.slice(0, 3).join(', ')})`);
        }
        if (decision && 'refused' in decision) {
          // Refused only for where it ends, judged against the next step's pin
          // as it stands NOW: re-judged at the end of the run (deferredPins).
          const otherwise = repinInput.endsElsewhere ? decideRepin({ ...repinInput, endsElsewhere: null }) : null;
          if (otherwise && !('refused' in otherwise) && candidate) {
            deferredPins.push({ step, candidate, decision: otherwise, incumbent, evidence: result.report.evidence?.values ?? {} });
            opts.progress(`[flow ${flow.name}] ${step.id}: ${decision.refused} — re-judged against the next step's pin at the end of this run`);
          } else {
            opts.progress(`[flow ${flow.name}] ${step.id}: ${decision.refused}`);
          }
        } else if (decision && candidate) {
          const applied = await applyRepin(step, candidate, decision, incumbent, result.report.evidence?.values ?? {});
          if (applied) {
            repinned = applied.skill;
            repinParams = applied.params;
          }
        }
      }
      usage.promptTokens += result.usage.promptTokens;
      usage.completionTokens += result.usage.completionTokens;
      usage.cachedTokens += result.usage.cachedTokens;
      const values: Record<string, string> = {};
      // A value that still carries a `{{…}}` is not a finding, it is an
      // unresolved reference that survived filling: banking it would publish
      // the literal `{{05-open.quotation_reference}}` as this step's output,
      // and every later step referencing it would inherit the marker and,
      // worse, type it. The already-satisfied path above has always dropped
      // these (`if (!/\{\{/.test(filled))`); one rule, both paths.
      for (const [k, v] of Object.entries(result.report.evidence?.values ?? {})) {
        const s = String(v);
        if (!/\{\{/.test(s)) values[k] = s;
      }
      // A recovery's model names its read-backs freely (ticketRef vs
      // ticket_ref vs ticket-id); later steps reference the names recorded at
      // capture time. Alias each expected output that is missing but present
      // under a cosmetically different key, so one cosmetic rename cannot
      // cascade every later step into recovery (the flow6 failure mode).
      if (recovered) {
        const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
        for (const want of step.outputs) {
          if (want in values) continue;
          const hits = Object.keys(values).filter((k) => norm(k) === norm(want));
          if (hits.length === 1) values[want] = values[hits[0]];
        }
      }
      // Mechanism 1 at the flow level (PLAN-replay-v2): the step's end-url
      // parts are outputs too, so a later step whose recorded value was
      // minted here (a dashboard uid in the post-create url) binds to THIS
      // run's value. Kept out of the step's reported values in the flow
      // result — they are addresses, not findings.
      // What a later step may reference is wider than what this step vouches
      // for: a zero-model replay's echoed reads (InstructionResult.published)
      // are the page's own words for its controls, and the compiled artifact
      // resolves the same references from them. Banked for references only —
      // `values`, the step's reported findings, keeps the confident set.
      const stepOutputs: Record<string, string> = referencableOutputs(values, result.published);
      // A consumed template value the report withheld: its one slot, this
      // run's own (InstructionResult.references) — only where a later step
      // consumes it, as the artifact publishes it (reportTemplateLines).
      for (const key of consumedReportedOutputs(flow.steps, step.id)) {
        const ref = result.references?.[key];
        if (ref !== undefined && !(key in stepOutputs)) stepOutputs[key] = ref;
      }
      try {
        // A model-driven end state has no reason to carry the recorded url
        // shape, so a recovered step does not wait for the consumed parts.
        const urlOuts = await captureUrlOutputs(await this.browser.getPage(), recovered ? undefined : wantedUrlOuts.get(step.id), step.id, this.runSpecific, trail?.urls, step.urlRoutes);
        for (const [key, value] of Object.entries(urlOuts)) {
          if (!(key in stepOutputs)) stepOutputs[key] = value;
        }
      } catch {
        /* browser gone — nothing to bind */
      }
      outputs[step.id] = stepOutputs;
      // Banked for every step, recovered or not (first appearance wins, so a
      // step the learning block already banked adds nothing twice).
      this.noteMintedIds(this.browser.script?.entriesSince(mark) ?? [], ledgerStep);
      const sk = result.skill;
      // Drift telemetry: record, never repair inline. One ticket per primary-
      // locator miss, plus one for a recovery with no structured miss to blame.
      if (sk?.invoked) {
        const pageUrlPattern = sk.replayUrl ? compiledUrlPattern(sk.replayUrl) : undefined;
        // Both forms travel: the pattern is cross-run evidence, the concrete
        // url is the only thing a repair pass can navigate back to. See
        // DriftTicket.pageUrl — a pattern that generalised a run-minted id is
        // unfillable afterwards, which is what used to send three of fwrd42's
        // tickets to "needs re-record" when they were perfectly patchable.
        const pageUrl = sk.replayUrl;
        for (const m of sk.misses ?? []) {
          driftTickets.push({
            flow: flow.name, step: step.id, skill: m.skill ?? sk.invoked, atStep: m.step, key: m.key,
            similarity: sk.similarity, missedLocator: m.primary, fallbackUsed: m.used, ...(m.usedIndex !== undefined ? { fallbackIndex: m.usedIndex } : {}), recovered,
            ...(m.banked ? { banked: true as const } : {}),
            // Site B: an inline heal travels as EVIDENCE — the proposal the step
            // ran on and the page rows it was picked from — so the ordinary drain
            // can patch the chain without a model, and so every repair becomes a
            // labelled case (bench/jev-repair-probe.mjs --tickets).
            ...(m.healed ? { healed: m.healed } : {}),
            ...(m.proposal ? { proposal: m.proposal } : {}),
            ...(m.rows?.length ? { rows: m.rows } : {}),
            ...(pageUrlPattern ? { pageUrlPattern } : {}),
            ...(pageUrl ? { pageUrl } : {}),
          });
        }
        if (recovered && !(sk.misses ?? []).length) {
          driftTickets.push({
            flow: flow.name, step: step.id, skill: sk.invoked, similarity: sk.similarity,
            missedLocator: null, fallbackUsed: null, recovered: true,
            fellBack,
            ...(sk.failReason ? { reason: sk.failReason } : {}),
            ...(pageUrlPattern ? { pageUrlPattern } : {}),
            ...(pageUrl ? { pageUrl } : {}),
          });
        }
      }
      // Cross-run evidence: did this run produce the same values here? That is
      // what decides whether a reference to one of them is a record pointer or
      // app furniture — the question run 1 could not answer. Only on success:
      // a blocked step's values describe how far it got, not what the app
      // shows. Nor on a partial one.
      if (judged.report.status === 'success') {
        // A read-back that is a JSON body publishes its scalar leaves under
        // `<output>#<path>`, the same names buildFlow recorded them by. Without
        // this expansion the replay reports only `body`, so a per-leaf verdict
        // could never be reached: the whole body is one string and any volatile
        // field in it makes every leaf look volatile.
        // Built as its own map rather than mutated into `stepOutputs`, which
        // was already handed to `outputs[step.id]` above: a later step resolves
        // `{{sid.body#path}}` by parsing the body (lookupOutput), so adding the
        // keys there would be redundant, and quietly changing a map another
        // step reads is how the fold defects in PLAN-progressive-automation
        // started.
        const evidenceOutputs: Record<string, string> = { ...stepOutputs };
        for (const [name, value] of Object.entries(stepOutputs)) {
          if (name.includes('#')) continue;
          for (const leaf of jsonLeaves(value, this.runSpecific)) {
            const key = `${name}#${leaf.path}`;
            if (!(key in evidenceOutputs)) evidenceOutputs[key] = leaf.value;
          }
        }
        // `stepOutputs`, not `values`: a step's url parts are outputs too, and
        // they are the population where shape was still deciding on its own.
        // buildFlow admits a url part as a reference on `looksLikeId` — a
        // 'first-run' prior with no evidence behind it (see shape.ts) — so a
        // route word that squeaks past it was referenced forever and a minted
        // id that did not look like one was left literal, with nothing that
        // could ever correct either. Running them through the same evidence
        // that judges reported values means a part a run contradicts is banked
        // as run-specific from then on (varyingValues), whatever it looks like.
        // Agreement is recorded but never acted on — see flow.ts RunSpecific.
        // The route this replay actually ended on, so a step that recovered
        // somewhere else contributes no verdict (FlowStep.route).
        const replayRoute = evidenceOutputs.url ? compiledUrlPattern(evidenceOutputs.url, undefined, { query: false }) : undefined;
        const changed = noteOutputEvidence(step, evidenceOutputs, replayRoute);
        if (changed.length) {
          evidenceChanged += changed.length;
          const verdict = (n: string) => {
            const ev = step.outputEvidence?.[n];
            // Only `varies` is a verdict; "no change yet" decides nothing.
            return ev && ev.differed === 0 ? 'no change yet' : 'varies';
          };
          opts.progress(`[flow ${flow.name}] ${step.id}: ${changed.map((n) => `${n}=${verdict(n)}`).join(', ')}`);
        }
        this.retireDeadReadLocators(flow, step, opts.progress);
        this.settleUnprovenReads(flow, step, opts.progress);
      }
      // A zero-model success that published nothing for a fact its instruction
      // explicitly asked to report (step-verdict.ts unansweredAsks: fwod82
      // 02-create's product and untaxed amount, fwgt8 01-open's issue titles,
      // fwsi8 01-signin's asset names). Said on the step, not a verdict: see
      // step-verdict.ts for the green steps a verdict would fail. Echo-reads
      // (result.published) answer; an output export pruned is still asked.
      // …and an asked output the pinned procedure can publish ONLY from a
      // recorded template literal, when this replay's report does not carry it
      // (step-verdict.ts unansweredForStep; fwgt10-n2/n3 01-open).
      const pinnedChain = (() => {
        const store = this.browser.learn;
        const pinned = step.skill && store ? store.get(step.skill) : null;
        if (!store || !pinned) return [];
        return pinned.seq ? store.list(pinned.origin).filter((m) => m.seq?.chain === pinned.seq!.chain).sort((x, y) => x.seq!.index - y.seq!.index) : [pinned];
      })();
      const unanswered =
        !recovered && result.report.status === 'success'
          ? unansweredForStep({
              instruction: step.instruction,
              outputs: step.outputs,
              pruned: (flow.pruned ?? []).find((p) => p.stepId === step.id)?.outputs ?? [],
              reported: values,
              published: Object.keys(result.published ?? {}),
              recorded: step.recorded ?? {},
              chain: pinnedChain,
            })
          : [];
      if (unanswered.length) opts.progress(`[flow ${flow.name}] ${step.id}: its instruction asks to report ${unanswered.join(', ')}, and this replay published no value for ${unanswered.length === 1 ? 'it' : 'them'}`);
      stepResults.push({
        id: step.id,
        status: partial.length ? 'partial' : result.report.status,
        summary: result.report.summary,
        ...(partial.length ? { partial } : {}),
        ...(unanswered.length ? { unanswered } : {}),
        values,
        tier: sk?.tier ?? null,
        // Why the model was needed, on the STEP — a ticket is only filed when
        // a pinned skill was actually invoked, so a skill that refused before
        // replaying left no record of the cause anywhere (sp4od 06-open).
        recovered,
        ...(recovered ? { fellBack } : {}),
        // A pinned replay that stopped part-way and that the model finished:
        // still tier A for compatibility, but model-assisted, and said so.
        // hsdx1-n2's 05-set read "tier A" over 17 recovery turns, and the
        // compiled spec — which has no model — threw at that very stop.
        ...(recovered && sk?.invoked && !sk.refused && sk.stepsReplayed < sk.stepsTotal
          ? { pinStopped: { skill: sk.invoked, step: sk.failedAt ?? sk.stepsReplayed + 1, why: sk.failReason ?? fellBack } }
          : {}),
        replayed: sk?.invoked ? `${sk.stepsReplayed}/${sk.stepsTotal}` : null,
        repaired: Boolean(sk?.repaired),
        turns: result.turns,
        // What the replay noticed on the way (a refill, a skipped toggle, a
        // fallback locator), quotable from the flow run record.
        ...(sk?.warnings?.length ? { warnings: sk.warnings.slice(0, MAX_STEP_WARNINGS) } : {}),
        // Uncapped: a sweep counts these (execution/shadow.ts).
        ...(sk?.shadow?.length ? { shadow: sk.shadow } : {}),
        ...(repinned ? { repinned } : {}),
        ...(repinParams ? { repinParams } : {}),
        // A success missing what the step declares it reports: a zero-model
        // replay drops a recorded value it could not re-read (fwgr36 01-open).
        ...(result.report.status === 'success' && unreportedOutputs(step, values).length ? { unreported: unreportedOutputs(step, values) } : {}),
      });
      if (result.report.status === 'success' && unreportedOutputs(step, values).length) {
        opts.progress(`[flow ${flow.name}] ${step.id}: succeeded without reporting ${unreportedOutputs(step, values).join(', ')}`);
      }
      if (result.report.status !== 'success') {
        // An adopted step does not halt the flow: the recording's own path
        // continued from this instruction's partial state (that continuation
        // is why it was adopted at all), so a replay that got as far as the
        // recording did is no worse off. If the work genuinely did not stick,
        // the NEXT step fails on its own terms and halts honestly.
        if (step.adopted) {
          opts.progress(`[flow ${flow.name}] ${step.id}: adopted step ended ${result.report.status} — continuing, as the recording's own path did`);
        } else {
          halted = true;
          break;
        }
      }
      // A recovery may have left a dialog open; sweep it at the next boundary.
      prevRecovered = recovered;
    }
    trail?.stop();

    // Deferred re-pins (see deferredPins): the next step's pin as it stands
    // now, this run's re-pins included. A step the run never reached keeps
    // its pin; so does one whose next pin still starts elsewhere.
    for (const d of deferredPins) {
      const r = stepResults.find((x) => x.id === d.step.id);
      if (!r || r.repinned || !this.browser.learn) continue;
      const next = flow.steps[flow.steps.findIndex((st) => st.id === d.step.id) + 1];
      const nextPin = next ? (pendingPins.get(next.id) ?? next.skill) : undefined;
      const why = pinEndsElsewhere(this.browser.learn, d.candidate.id, nextPin);
      if (why) {
        opts.progress(`[flow ${flow.name}] ${d.step.id}: not re-pinning ${d.candidate.id} — ${why}`);
        continue;
      }
      const applied = await applyRepin(d.step, d.candidate, d.decision, d.incumbent, d.evidence);
      if (applied) {
        r.repinned = applied.skill;
        r.repinParams = applied.params;
        opts.progress(`[flow ${flow.name}] ${d.step.id}: re-pinned ${applied.skill} — it ends where the next step's pin (${nextPin ?? 'none'}) now starts`);
      }
    }

    // Re-pin any repaired steps so the flow file itself gets cheaper next run.
    let updated = 0;
    for (const r of stepResults) {
      if (r.repinned) {
        const step = flow.steps.find((st) => st.id === r.id);
        if (step) {
          step.skill = String(r.repinned);
          if (r.repinParams) step.params = r.repinParams as Record<string, string>;
          // A graduated adopted step is no longer model-first: it now owns a
          // skill that completed it, so drop the flag that gave it the doubled
          // recovery budget and the 'adopted' recovery route.
          if (graduated.has(String(r.id)) && step.adopted) delete step.adopted;
          updated++;
        }
      }
    }
    // Evidence is written back even when nothing was re-pinned: it is the
    // whole point of this run for a flow whose references cannot resolve yet.
    // ...and even when the run HALTED: a url position this run watched vary is
    // evidence the next run must start with, whether or not the step that saw
    // it completed (fwgr41-n2).
    if (updated || evidenceChanged || varianceNoted) saveFlow(flow, flowFile);
    // SITE FACTS (stage 0, skills/facts-url.ts): this run's route observations and facts.* shadow rows.
    flushSiteFacts(this.browser.learn, this.valueFacts()?.session ?? this.opts.session, `flow ${flow.name}`);
    // SITE FACTS stage 1 (skills/facts-rewrite.ts): a fact this run made reliable widens the origin's stored patterns.
    rewriteOrigins(this.browser.learn, [flow.origin, originOf(flow.startUrl)]);

    const passed =stepResults.filter((r) => r.status === 'success').length;
    return {
      flow: flow.name,
      // A partial step (step-verdict.ts) did not halt the run, and does not let it call itself a success either.
      status: halted && passed < flow.steps.length ? 'halted' : stepResults.some((r) => r.status === 'partial') ? 'partial' : 'success',
      steps: stepResults,
      passed,
      total: flow.steps.length,
      repinned: updated,
      drift: driftTickets.length,
      ...(driftTickets.length ? { driftTickets } : {}),
      wallMs: Date.now() - started,
      model: opts.provider.model,
      // What the replay actually cost. `usageByModel` is the accurate
      // per-model split (recordUsage buckets each instruction under the
      // provider that ran it, escalations under theirs); `usage` +
      // `recoveryModel` remain as the coarse fallback for older tooling,
      // priced at the dearest tier in play — an over-, never under-estimate.
      usage,
      usageByModel: diffUsageByModel(usageBefore, this.state.usageByModel),
      // Backends the routing host picked for this replay's calls — the same
      // reason usageByModel exists: a token split cannot be priced when one
      // model id maps to backends that differ in price (see state.servedByModel).
      servedByModel: this.state.servedByModel,
      recoveryModel: opts.recovery.model,
      // The provider name the daemon actually resolved (flag > env > global
      // config > default), not env-or-default: fwrd43's replays ran on
      // openrouter from the global config, were labelled "zhipu", found no
      // rate under that name, and the sweep priced 15–20 recovery turns at $0.
      provider: resolveProviderConfig().provider,
    };
  }

  /**
   * One assertion step of a flow run (FlowStep.kind 'assert'): its pinned
   * procedure replayed segment by segment with NO model on any path, and the
   * step's result. The decision is step-verdict.ts runAssertStep, which is
   * handed the replay and nothing else; this method supplies the daemon's
   * side — the replay itself, the recording group, the store's success count
   * and the drift tickets.
   *
   * What it deliberately does not do, each of which the ordinary step path
   * does: try another candidate, hand a stop to recovery, learn from the run,
   * move or re-bind the pin, synthesize or retire reads, fold candidate
   * evidence onto the stored chain, or count a miss against the procedure. A
   * check that failed is a check that worked; two failing runs of a broken
   * app must not demote it (and with it refuse the flow's compile).
   */
  private async runAssertFlowStep(
    flowName: string,
    step: { id: string; skill?: string },
    input: {
      /** The step's sentence with this run's references filled in. */
      text: string;
      pinned: Skill | null;
      /** The pin's chain, in segment order. */
      chain: Skill[];
      /** The flow's stored bindings for the pin, resolved; null when the step carries none. */
      params: Record<string, string> | null;
      unresolved: string[];
      screenshotDir: string;
      signal: AbortSignal;
      progress: (m: string) => void;
    },
  ): Promise<{ result: FlowStepResult; tickets: DriftTicket[] }> {
    const store = this.browser.learn;
    const { pinned, text } = input;
    // The flow's bindings are authoritative; a step exported without any binds
    // from its own sentence, as a pinned step does (learn.ts selectCandidates).
    const params = input.params ?? (pinned ? (Object.keys(pinned.params).length ? bindSkill(pinned, text, this.knownValues()) : {}) : null);
    let url = '';
    try {
      url = (await this.browser.getPage()).url();
    } catch {
      /* browser gone — the replay below says so */
    }
    // Recorded as the assertion it is, so a flow exported from this session
    // keeps the step's kind (RecordedInstruction.assert).
    this.browser.script?.beginInstruction(text, { ...(url ? { url } : {}), assert: true });
    const outcome = await runAssertStep<Skill, ReplayResult>({
      sentence: text,
      pin: step.skill,
      chain: input.chain,
      params,
      unresolved: input.unresolved,
      aborted: () => input.signal.aborted,
      replay: async (skill, bound) => {
        input.progress(`[assert] checking ${skill.id} without the model`);
        const execution = await executeTool(this.browser, 'run_skill', { id: skill.id, params: bound }, input.screenshotDir, input.signal);
        if (!execution.replay) throw new Error(execution.result.slice(0, 200));
        return execution.replay;
      },
    });
    const tickets: DriftTicket[] = [];
    const warnings: string[] = [];
    for (const { skill, res } of outcome.ran) {
      // A clean replay counts toward the procedure's validation; a miss is
      // never a strike (see above).
      if (res.ok) store?.recordOutcome(skill.id, { ok: true, fallthroughs: res.fallthroughs, instructionSucceeded: true });
      warnings.push(...res.warnings.map((w) => `${skill.id}: ${w}`));
      const pageUrlPattern = res.url ? compiledUrlPattern(res.url) : undefined;
      for (const m of res.misses) {
        // Drift is filed as for any step WHERE ITS REPAIR NEEDS NO MODEL: a
        // recorded candidate that names the element stood in for the primary,
        // and the drain puts it first (repair.ts promote-fallback). Every
        // other miss — the whole chain dead, or only a positional rung left —
        // is what the drain would ask a model to re-locate, and an
        // assertion's target is never re-located (CONTRACT-assert.md, decision
        // 3). Those are filed with no locator to patch and the miss in
        // `reason`, which triage reports and leaves alone.
        const stood = m.usedIndex !== undefined ? skill.steps[Number(m.step) - 1]?.locators[m.key]?.[m.usedIndex] : undefined;
        const promotable = Boolean(m.used !== null && stood && !structural(stood));
        tickets.push({
          flow: flowName, step: step.id, skill: skill.id, atStep: m.step, key: m.key, similarity: res.similarity, recovered: false,
          ...(promotable
            ? { missedLocator: m.primary, fallbackUsed: m.used, ...(m.usedIndex !== undefined ? { fallbackIndex: m.usedIndex } : {}) }
            : { missedLocator: null, fallbackUsed: null, reason: `assertion: ${m.primary} did not resolve${m.used ? `; ${m.used} stood in` : ' and nothing recorded stood in'} — never re-located by a model, re-record the assertion if the page changed` }),
          ...(pageUrlPattern ? { pageUrlPattern } : {}),
          ...(res.url ? { pageUrl: res.url } : {}),
        });
      }
    }
    const status = outcome.status === 'success' ? ('success' as const) : outcome.status === 'blocked' ? ('blocked' as const) : ('failure' as const);
    input.progress(`[flow ${flowName}] ${step.id}: ${outcome.status === 'success' ? outcome.summary : outcome.status === 'blocked' ? 'stopped before the assertion was checked' : `ASSERTION ${outcome.assert?.kind === 'failed' ? 'FAILED' : 'COULD NOT BE CHECKED'} — ${outcome.summary}`}`.slice(0, 600));
    // Keep the conversation and the recording coherent for what follows, as
    // a zero-model replay does (replayDirectOnce).
    this.state.messages.push({ role: 'user', content: text });
    this.state.messages.push({ role: 'assistant', content: `[report] ${status}: ${outcome.summary}` });
    this.browser.script?.endInstruction({
      status,
      summary: outcome.summary,
      values: {},
      ...(pinned ? { skill: pinned.id } : {}),
      ...(params && Object.keys(params).length ? { skillParams: params } : {}),
      tier: 'A',
    });
    return {
      tickets,
      result: {
        id: step.id,
        status: outcome.status,
        summary: outcome.summary,
        ...(outcome.assert ? { assert: outcome.assert } : {}),
        ...(outcome.reason ? { reason: outcome.reason } : {}),
        values: {},
        tier: 'A',
        recovered: false,
        replayed: outcome.replayed,
        repaired: false,
        turns: 0,
        ...(warnings.length ? { warnings: warnings.slice(0, MAX_STEP_WARNINGS) } : {}),
      },
    };
  }

  /**
   * Tier A: try a validated, template-matching skill before the model is
   * involved at all. Returns a finished result when the replay completed, a
   * prelude for the agent when it stopped part-way, or nothing when no skill
   * matched (the common case, and free: one store read, no page round trip).
   *
   * The urls the replay's page lands on are kept for its report (round 63,
   * Ghost fwgh17 04-open): a given url the chain LOADED — in any segment, not
   * only the page it ends on — was observed there (execution/report.ts
   * GivenEvidence.visited), as the artifact's step body keeps the same trail.
   */
  private async replayDirect(
    instruction: string,
    screenshotDir: string,
    signal: AbortSignal,
    progress: (m: string) => void,
    chosen?: { id: string; params?: Record<string, string> },
    /** `assert`: the `sitelooper assert` command's replay — only assertion procedures match (learn.ts matchTemplate). */
    mode?: { assert?: boolean },
  ) {
    let trail: ReturnType<typeof urlTrail> | null = null;
    try {
      trail = urlTrail(await this.browser.getPage());
    } catch {
      trail = null;
    }
    try {
      return await this.replayDirectOnce(instruction, screenshotDir, signal, progress, trail?.urls ?? [], chosen, mode);
    } finally {
      trail?.stop();
    }
  }

  private async replayDirectOnce(
    instruction: string,
    screenshotDir: string,
    signal: AbortSignal,
    progress: (m: string) => void,
    /** The urls the page has landed on since this replay began (urlTrail): what a given url is observed by. */
    visited: readonly string[],
    /** Flow replay pins the skill (and may supply its params); without it, fall back to a validated template match. */
    chosen?: { id: string; params?: Record<string, string> },
    mode?: { assert?: boolean },
    /**
     * `why` explains a fallback. Tier B is expensive and its causes are not
     * visible from the outside: a step that fell back with no locator miss and
     * no fail reason produced an identical drift ticket whether no skill
     * matched, a precondition refused, or the replay stopped part-way. Three
     * different bugs, one signature.
     */
  ): Promise<{
    done?: InstructionResult;
    prelude?: string;
    partial?: Partial<SkillRecord>;
    wrongRecord?: string;
    why?: string;
    urlVariance?: string[];
    /**
     * The PINNED skill refused because the page is past its start — the record
     * it creates already exists (ReplayResult.pastStart). Its work here is
     * done by an earlier step, so the flow runner may hand the pin to whatever
     * carried the step instead, a read-only sibling included (fwod68 03-open).
     */
    pinPast?: boolean;
    /**
     * The procedure that ran (the segment that stopped, on a stop) and the
     * params it ran with, on `done` and on a part-way stop alike: what the
     * `assert` command lists its checks from, and how it knows the stop was
     * a stored assertion's miss.
     */
    replayed?: { skill: Skill; params: Record<string, string> };
  }> {
    // What the replays below WATCHED a url position hold that the recording did
    // not (ledger.ts urlVarianceValues). Carried out of here on every exit,
    // success or stop: variance is an observation about the environment, and
    // fwgr41-n2 made this exact observation one step before it stopped and lost
    // it. The caller seeds the ledger with it and banks it on the flow.
    const urlVariance: string[] = [];
    const varianceSeen = (diffs: readonly import('../execution/url.js').UrlSegDiff[] | undefined): void => {
      for (const v of urlVarianceValues(diffs ?? [])) if (!urlVariance.includes(v)) urlVariance.push(v);
    };
    const withVariance = <T extends object>(out: T): T & { urlVariance?: string[] } =>
      urlVariance.length ? { ...out, urlVariance: [...urlVariance] } : out;
    const store = this.browser.learn;
    if (!store || !this.browser.isOpen) return { why: 'no skill store, or the browser is closed' };
    let url: string;
    try {
      url = (await this.browser.getPage()).url();
    } catch {
      return { why: 'could not read the page url' };
    }
    const origin = originOf(url);
    if (!origin) return { why: `no origin for ${url}` };
    // Candidates for this instruction, best track record first. In flow mode
    // the pinned skill is only a hint that names the procedure family —
    // selection is by the store's own lifecycle (validated > success rate >
    // experience), so a fragile pin cannot dominate the step run after run.
    let candidates: { skill: import('../skills/store.js').Skill; params: Record<string, string> }[];
    const asserting = Boolean(mode?.assert);
    // Never for an assertion: going to a procedure's start page is acting,
    // and an assertion is about the page the caller left the browser on.
    const startNav = !asserting && process.env.SITELOOPER_START_NAV === 'on';
    if (chosen) {
      candidates = selectCandidates(store.list(origin), chosen.id, instruction, chosen.params, this.knownValues());
    } else {
      // An assertion is matched only by `assert`, and `assert` matches only
      // assertions (learn.ts matchTemplate): filtered here too, so the
      // reworded match below is asked about the same set.
      const skills = store.list(origin).filter((sk) => Boolean(sk.assert) === asserting);
      let m = matchTemplate(skills, instruction, url, this.knownValues(), { assert: asserting });
      // SITELOOPER_START_NAV=on: a skill that starts on a CONCRETE page is eligible from
      // anywhere (paraphrase.ts concreteStart) — tried as if the browser stood there, and
      // navigated to below only if it is the one chosen.
      if (!m && startNav) {
        for (const start of new Set(skills.map(concreteStart).filter((s): s is string => Boolean(s)))) {
          m = matchTemplate(skills, instruction, start, this.knownValues(), { assert: asserting });
          if (m) break;
        }
      }
      m ??= await this.matchReworded(skills, instruction, url, progress, startNav);
      candidates = m ? [m] : [];
    }
    if (!candidates.length) return { why: chosen ? `the pinned skill ${chosen.id} bound no params for this instruction` : 'no validated skill matched the instruction and page' };
    // An assertion's replay is recorded as an assertion (RecordedInstruction
    // .assert): the command's own, and a flow step whose every candidate is
    // an assertion procedure.
    this.browser.script?.beginInstruction(instruction, {
      url,
      ...(asserting || candidates.every((c) => c.skill.assert) ? { assert: true as const } : {}),
      ...(this.declaredNow.length ? { declaredOutputs: [...this.declaredNow] } : {}),
    });
    let match: { skill: import('../skills/store.js').Skill; params: Record<string, string> } | null = null;
    let replay: NonNullable<Awaited<ReturnType<typeof executeTool>>['replay']> | null = null;
    let attempts = 0;
    let wrongRecord: string | undefined;
    let pinPast = false;
    const refusals: string[] = [];
    // The chosen skill starts elsewhere: go to its own recorded start page first. The move is
    // recorded inside this instruction's group, and undone below if the skill then refuses.
    let movedFrom: string | null = null;
    const head = !chosen ? candidates[0]?.skill : undefined;
    const startAt = head && !urlMatches(head.preconditions.urlPattern, url) ? concreteStart(head) : null;
    if (startAt) {
      progress(`[skill] ${head!.id} starts on ${startAt}; going there first`);
      const moved = await executeTool(this.browser, 'goto', { url: startAt }, screenshotDir, signal);
      if (moved.isError) return { why: `could not reach ${head!.id}'s start page ${startAt}` };
      movedFrom = url;
    }
    // One echo ledger per attempt, spanning its chain (round 61): a segment's
    // read of a control an earlier segment filled is judged as an echo too
    // (execution/echo.ts judgeEcho), as the artifact keeps one per flow step.
    let echoLedger = new Set<string>();
    for (const cand of candidates) {
      if (attempts >= MAX_CANDIDATE_ATTEMPTS) break;
      echoLedger = new Set<string>();
      progress(`[skill] trying ${cand.skill.id} (${cand.skill.status}, ${cand.skill.stats.successes}/${cand.skill.stats.uses}) without the model`);
      const execution = await executeTool(this.browser, 'run_skill', { id: cand.skill.id, params: cand.params, echoLedger }, screenshotDir, signal);
      const r = execution.replay;
      if (!r) return { why: `run_skill returned nothing for ${cand.skill.id}` };
      varianceSeen(r.urlDiffs);
      if (r.refused) {
        // Right template, wrong record: no other skill can fix that, so keep
        // the reason and let the caller re-establish the page (see below).
        if (r.wrongRecord) wrongRecord = r.wrongRecord;
        // The pin refused because the record it creates already exists: its
        // work is done here, and the caller may move the pin (see pinPast).
        if (r.pastStart && chosen && cand.skill.id === chosen.id) pinPast = true;
        refusals.push(`${cand.skill.id}: ${r.reason ?? 'refused'}`);
        continue; // wrong page / bad params: nothing ran, free to try the next
      }
      attempts++;
      match = cand;
      replay = r;
      if (r.ok) break;
      // An assertion that missed at its FIRST check has also run no step and
      // touched nothing, and it is not a candidate that failed to start: the
      // miss is its answer (execution/assert.ts). No strike, no next
      // candidate — it stops below like any part-way stop, and the caller
      // reads the miss off `partial.failReason`.
      if (r.stepsRun === 0 && !r.acted && !r.created.length && !cand.skill.assert) {
        // Failed before touching the page — safe to try the next candidate.
        // `stepsRun === 0` alone does NOT establish that: a step whose action
        // fires and whose expectation then fails stops without counting, so
        // the click already happened. Trying the next candidate then clicks
        // Create a second time, which is the shape of fwod13 finishing with
        // 2 and 3 orders where the task creates one.
        // Record the failure so the store's own lifecycle (two strikes →
        // demoted) drops a flaky skill out of selection.
        store.recordOutcome(cand.skill.id, { ok: false, failedAt: r.failedAt, fallthroughs: r.fallthroughs, instructionSucceeded: false });
        // Recorded, or the fallback reason reads "no candidate ran" and names
        // neither the skill nor the failure — which is exactly what fwrd28l's
        // one tier-B step reported, leaving nothing to diagnose it with.
        refusals.push(`${cand.skill.id}: failed at step ${r.failedAt ?? '?'} before touching the page — ${r.reason ?? 'no reason recorded'}`);
        match = null;
        replay = null;
        continue;
      }
      // A partial stop because the page is PAST the procedure's start — the
      // record it creates already exists — with nothing created by what ran:
      // the steps before the gate were the way to the page, and the work the
      // pin would have done there is done. fwod71-n2's 04-open ran its first
      // step and stopped before the save its second step gates, on the
      // quotation the graduated 03-create had already saved; the pin stayed,
      // and n3 met the same gate. The pin is nothing to keep (see pinPast).
      if (r.pastStart && chosen && cand.skill.id === chosen.id && !r.created.length) pinPast = true;
      break; // partial: the page has changed — hand what ran to recovery, never restart another candidate
    }
    if (!match || !replay) {
      // Nothing ran: put the browser back where the caller left it before the model takes over.
      if (movedFrom) await executeTool(this.browser, 'goto', { url: movedFrom }, screenshotDir, signal).catch(() => null);
      const why = refusals.length ? `every candidate refused — ${refusals.join('; ')}` : 'no candidate ran';
      return withVariance({ ...(wrongRecord ? { wrongRecord } : {}), ...(pinPast ? { pinPast } : {}), why });
    }

    // Walk the segment chain: a multi-segment skill replays segment by
    // segment, each gated by its own precondition. A cleanly-replayed
    // segment's outcome is recorded on ITS skill immediately (its own success
    // regardless of what later segments do — that independence is the point
    // of segmentation); the LAST replay, clean or not, is left to the
    // instruction-level learning so it is not double-counted. On a mid-chain
    // stop, recovery inherits only the failed segment's blame.
    const agg = {
      stepsRun: replay.stepsRun,
      stepsTotal: replay.stepsTotal,
      fallthroughs: replay.fallthroughs,
      misses: replay.misses.map((m) => ({ ...m, skill: replay!.skill })),
      // Every segment's replay warnings, each tagged with its skill: the flow
      // run's step record carries them (fwvk2 n2 01-open fell back with no
      // record of whether a refill had been tried).
      warnings: replay.warnings.map((w) => `${replay!.skill}: ${w}`),
      shadow: replay.shadow.map((w) => `${replay!.skill}: ${w}`),
      evidence: replay.candidateEvidence.map((e) => ({ ...e, skill: match!.skill.id })),
      values: { ...replay.values },
      echoed: [...replay.echoedValues],
      // The typed slots a commit showed, every segment (phase B provenance, stage 1).
      committed: [...(replay.committed ?? [])],
      skipped: [...(replay.skippedReads ?? [])],
      segmentsDone: 0,
    };
    // Values the replay itself minted ({{dN}}): bound in the segment that
    // minted them, threaded into every later segment's params so a later
    // precondition/locator references THIS run's identifier.
    const derived: Record<string, string> = { ...replay.derivedValues };
    let current = match.skill;
    let last = match.skill; // whose replay `replay` currently holds
    // Each segment the walk advanced past, with what its replay did: a stop
    // later in the chain hands ALL of it to recovery (renderChainStop).
    const earlier: { skill: typeof current; res: typeof replay }[] = [];
    while (replay.ok && current.seq && current.seq.index < current.seq.of - 1) {
      const segmentAt = (index: number) => store.list(origin).find((s) => s.seq?.chain === current.seq!.chain && s.seq?.index === index);
      // A DETOUR segment with nothing to do on this run is passed over
      // (Skill.detour, replay.ts pastDetours over the shared detourGiven — the
      // artifact asks the same before the same segment): the recording's goto
      // was sent elsewhere and that segment worked its way back; this run's
      // goto was given the page it asked for. fwen3-luna's 01-signin: recorded
      // signed in, so a log-out segment sits between `goto /login` and the
      // sign-in; a browser that is not signed in is already on /login. The
      // segment after it is gated on its own precondition as ever, and no
      // outcome is recorded for a segment that did not run.
      const liveUrl = await this.browser
        .getPage()
        .then((p) => p.url())
        .catch(() => '');
      const passed = pastDetours(segmentAt, current.seq.index + 1, liveUrl, { ...match.params, ...derived });
      for (const skipped of passed.skipped) {
        const note = detourSkippedNote(skipped.id, skipped.detour!.asked, liveUrl);
        progress(`[skill] chain ${current.seq.chain}: ${note}`);
        agg.warnings.push(note);
      }
      const next = passed.next;
      if (!next) {
        replay = { ...replay, ok: false, reason: `segment ${current.seq.index + 2}/${current.seq.of} of this procedure chain is missing from the store` };
        break;
      }
      // The just-finished segment succeeded on its own terms — record it now.
      // Not the head: instruction-level learning records the head (as
      // record.invoked) when the chain succeeds, and the block after the walk
      // does when it fails — recording it here too doubled its stats.
      if (last.id !== match.skill.id) store.recordOutcome(last.id, { ok: true, fallthroughs: replay.fallthroughs, instructionSucceeded: true });
      agg.segmentsDone++;
      earlier.push({ skill: current, res: replay });
      progress(`[skill] chain ${current.seq.chain}: segment ${next.seq!.index + 1}/${next.seq!.of} → ${next.id}`);
      const nextExec = await executeTool(this.browser, 'run_skill', { id: next.id, params: { ...match.params, ...derived }, echoLedger }, screenshotDir, signal);
      const r = nextExec.replay;
      if (!r) return withVariance({});
      varianceSeen(r.urlDiffs);
      Object.assign(derived, r.derivedValues ?? {});
      // A chain's earlier segment may have created the record the later one
      // stops on; recovery needs the whole chain's creations, not the last
      // segment's. (Reassigning `replay` first and then pushing r.created into
      // it doubled this segment's and lost the earlier ones.)
      const createdSoFar = replay.created;
      replay = r;
      replay.created = [...createdSoFar, ...r.created];
      // A later segment refused as past ITS start, the chain having created
      // nothing so far: the record this chain would create is already on the
      // page, so the pin is past its start as a whole (same rule as the head
      // case above).
      if (r.pastStart && chosen && match.skill.id === chosen.id && !replay.created.length) pinPast = true;
      last = next;
      current = next;
      agg.stepsRun += r.stepsRun;
      agg.stepsTotal += r.stepsTotal;
      agg.fallthroughs += r.fallthroughs;
      agg.misses.push(...r.misses.map((m) => ({ ...m, skill: next.id })));
      agg.warnings.push(...r.warnings.map((w) => `${next.id}: ${w}`));
      agg.shadow.push(...r.shadow.map((w) => `${next.id}: ${w}`));
      agg.evidence.push(...r.candidateEvidence.map((e) => ({ ...e, skill: next.id })));
      Object.assign(agg.values, r.values);
      agg.echoed.push(...r.echoedValues);
      agg.committed.push(...(r.committed ?? []));
      agg.skipped.push(...(r.skippedReads ?? []));
    }
    // The walk records each segment when it advances PAST it, and the
    // instruction-level learning records the head (record.invoked). A chain's
    // FINAL segment is neither — record it here, or it could never validate.
    if (replay.ok && last.id !== match.skill.id) {
      store.recordOutcome(last.id, { ok: true, fallthroughs: replay.fallthroughs, instructionSucceeded: true });
    }
    // A chain that advanced past its head and then stopped: the head's clean
    // replay is real evidence, and record.invoked now names the failing
    // segment, so nothing else will bank it.
    if (!replay.ok && agg.segmentsDone > 0) {
      store.recordOutcome(match.skill.id, { ok: true, fallthroughs: 0, instructionSucceeded: true });
    }
    // Per-candidate evidence, folded on ONLY when the run got past these steps
    // — the same rule the url generalisations follow. A miss inside a run that
    // then failed says more about the run than about the locator. This is what
    // decides whether a recorded id is a real handle or an ephemeral one:
    // observation across runs, not the shape of the token.
    if (replay.ok) {
      const bySkill = new Map<string, typeof agg.evidence>();
      for (const e of agg.evidence) {
        if (!e.skill) continue;
        bySkill.set(e.skill, [...(bySkill.get(e.skill) ?? []), e]);
      }
      for (const [id, list] of bySkill) recordCandidateEvidence(store, id, list);
      // A primary banked here as an ambiguous miss beneath a positional winner
      // is the same miss its drift ticket reports; say so on the miss, so the
      // ticket fold does not count this run twice (foldTicketEvidence).
      for (const e of agg.evidence) {
        if (e.hit !== undefined || !e.missed.includes(0)) continue;
        for (const m of agg.misses) if (m.skill === e.skill && m.step === e.step && m.key === e.key && m.used !== null) m.banked = true;
      }
    }

    const record: Partial<SkillRecord> = {
      // On success the chain head answers for the whole run; on a stop, the
      // segment that stopped does, so demotion and variants attach to it.
      invoked: replay.ok ? match.skill.id : last.id,
      stepsReplayed: replay.ok ? agg.stepsRun : replay.stepsRun,
      stepsTotal: replay.ok ? agg.stepsTotal : replay.stepsTotal,
      refused: Boolean(replay.refused),
      // A later segment's own gate refused the page the chain brought it to:
      // the procedure stopped there as surely as a step that failed, and only
      // a refusal of the head or of a sibling candidate (handled above, never
      // reaching here) is "nothing ran". kimai hakm1/hbkm3, grocy hbgc2/hbgc3:
      // n2 and n3 both refused the segment after a literal goto (identity
      // `{{v1}} is not confirmed`), and its stats still read uses 1, successes
      // 1 — unproven-pin never fired and the compiled spec failed there.
      ...(reachedGateRefusal(replay, last.id, match.skill.id) ? { reachedRefusal: true } : {}),
      fallthroughs: agg.fallthroughs,
      similarity: replay.similarity,
      ...(agg.misses.length ? { misses: agg.misses } : {}),
      ...(agg.warnings.length ? { warnings: agg.warnings } : {}),
      ...(agg.shadow.length ? { shadow: agg.shadow } : {}),
      ...(agg.skipped.length ? { skippedReads: [...new Set(agg.skipped)] } : {}),
      ...(replay.reason ? { failReason: replay.reason } : {}),
      ...(replay.failedAt !== undefined ? { failedAt: replay.failedAt } : {}),
      // The gate a part-way stop was over, named by the segment that stopped
      // (`last`), for the flow runner's harmless-stop relaxation.
      ...(!replay.ok && replay.stopGate ? { stopGate: replay.stopGate } : {}),
      replayUrl: replay.url,
      deterministicActions: agg.stepsRun,
      totalActions: agg.stepsRun,
      tier: 'A',
    };
    if (!replay.ok) {
      return withVariance({
        prelude: renderChainStop(earlier, last, replay),
        partial: record,
        why: `${last.id} stopped at step ${replay.failedAt ?? '?'} — ${replay.reason ?? 'no reason recorded'}`,
        ...(pinPast ? { pinPast } : {}),
        replayed: { skill: last, params: { ...match.params, ...derived } },
      });
    }
    // Drop echo reads from the report's confident values: a value the skill
    // only re-read from a control it set itself is not proof the app persisted
    // it (grafana's time picker — see ReplayResult.echoedValues), so the flow
    // stops reporting a persist it cannot vouch for. Dropped from the REPORT
    // only: every live read, echoes included, still goes out as `published`
    // (InstructionResult.published) for a later step's reference to resolve
    // to, which is what the compiled artifact does with the same read
    // (emit.ts echoRead: "the value is still published"). A value re-observed
    // by a NON-echo read in another segment survives here too.
    const confidentValues = { ...agg.values };
    for (const key of agg.echoed) {
      if (!Object.keys(agg.values).includes(key)) continue;
      // Keep it only if some segment read it back WITHOUT it being an echo
      // there — i.e. it appears in values but the echoed list is not the whole
      // story. Simplest sound rule: echoed anywhere ⇒ not confident.
      delete confidentValues[key];
    }
    if (agg.echoed.length) progress(`[replay] dropped ${agg.echoed.length} echo read(s) from confident values: ${[...new Set(agg.echoed)].join(', ')}`);
    // The report's recorded text is checked against the page the chain ends
    // on (replayReport): fwrd86 06-delete published "Created: 2026-09-23"
    // around this run's ticket id, on every replay, on any day.
    // The params carry what the chain derived ({{dN}}): fwec8 02-create's
    // tail reports the record id its save segment minted from the live url.
    // Echoed keys are withheld from the template too: the guard dropped them
    // from the confident values, and refilling them from "{{v4}}" put them
    // straight back (fwrd86 01-signin ticket_title) — the artifact never did.
    // A value made only of params is published only where this run observed
    // it — on the page, in a read, or typed by a segment of the chain it
    // walked (round 60, fwgt11 07-add published "bug" beside a live
    // labels_shown of "priority-high").
    const { report, withheld, unobservedProse, references, given, typed } = await replayReport(() => this.browser.getPage(), last, { ...match.params, ...derived }, confidentValues, {
      withhold: agg.echoed,
      instruction,
      chain: [...earlier.map((e) => e.skill), last],
      committed: agg.committed,
      visited,
    });
    if (withheld.length) progress(`[replay] withheld ${withheld.length} report value(s) whose recorded text this run's page did not show: ${withheld.join(', ')}`);
    if (given.length) {
      const said = given.map((key) => `${last.id}: ${givenWarning(key)}`);
      for (const line of said) progress(`[replay] ${line}`);
      record.warnings = [...(record.warnings ?? []), ...said];
      record.given = given;
    }
    // A value carrying a slot the chain typed that nothing committed: an echo
    // of the run's own typing, withheld from the report (phase B provenance,
    // stage 1), as the artifact withholds it (run.referenceOnly).
    if (typed.length) {
      const said = typed.map((key) => `${last.id}: ${typedWarning(key)}`);
      for (const line of said) progress(`[replay] ${line}`);
      record.warnings = [...(record.warnings ?? []), ...said];
    }
    if (unobservedProse.length) progress(`[replay] dropped ${unobservedProse.length} summary clause(s) this run did not observe`);
    // Declared outputs (`do --output`) the replay did not publish: the
    // instruction fails naming them, as the loop files a report that left
    // one out (shared/declared-outputs.ts).
    const undeclared = missingDeclared(this.declaredNow, report.evidence?.values);
    if (undeclared.length) {
      progress(`[replay] declared output(s) not reported: ${undeclared.join(', ')}; filed as a failure`);
      report.status = 'failure';
      report.summary = missingDeclaredSummary(undeclared, report.summary);
    }
    // Keep the conversation coherent for later instructions: the same one-line
    // entry the loop would have written.
    this.state.messages.push({ role: 'user', content: instruction });
    const facts = Object.entries(report.evidence?.values ?? {})
      .map(([k, v]) => `${k}=${v}`)
      .join(', ');
    this.state.messages.push({ role: 'assistant', content: `[report] ${report.status}: ${report.summary}${facts ? ' | ' + facts : ''}` });
    // Close the recording's instruction group the way the loop's finish()
    // does. Without it a zero-model step had steps but no report, the flow
    // export dropped it, and the replayed sign-in went missing from the flow.
    this.browser.script?.endInstruction({
      status: report.status,
      summary: report.summary,
      values: Object.fromEntries(Object.entries(report.evidence?.values ?? {}).map(([k, v]) => [k, String(v)])),
      skill: match.skill.id,
      ...(Object.keys(match.params).length ? { skillParams: match.params } : {}),
      tier: 'A',
    });
    return withVariance({
      done: {
        report,
        turns: 0,
        usage: { promptTokens: 0, completionTokens: 0, cachedTokens: 0 },
        // A zero-model replay: no model time, and its browser time is the replay's own figure.
        timing: { totalMs: 0, modelMs: 0, toolMs: 0, modelCalls: 0, turns: [] },
        screenshots: [],
        skill: { listed: [match.skill.id], repaired: false, ...record } as SkillRecord,
        published: { ...agg.values },
        ...(Object.keys(references).length ? { references } : {}),
      },
      ...(pinPast ? { pinPast } : {}),
      replayed: { skill: match.skill, params: { ...match.params, ...derived } },
    });
  }

  /**
   * The result of an `assert` whose stored assertion MISSED on direct replay
   * (the part-way stop replayDirect returned): a failure carrying the message
   * the replay raised (assertFailure's text, in `partial.failReason`), zero
   * turns, and the instruction group closed as the loop would close it — the
   * replay opened it and nothing else will. `blocked` only when the stop was
   * the operator's, which says nothing about the condition.
   */
  private missedAssertion(
    instruction: string,
    replayed: { skill: Skill; params: Record<string, string> },
    partial: Partial<SkillRecord>,
    stopped: boolean,
  ): InstructionResult {
    const status = stopped ? ('blocked' as const) : ('failure' as const);
    const summary = stopped
      ? `The assertion was stopped before it was checked (${replayed.skill.id}, step ${partial.failedAt ?? '?'}).`
      : (partial.failReason ?? `the stored assertion ${replayed.skill.id} stopped at step ${partial.failedAt ?? '?'} without a reason`);
    const kind = assertFailureKind(partial.failReason ?? '');
    this.state.messages.push({ role: 'user', content: instruction });
    this.state.messages.push({ role: 'assistant', content: `[report] ${status}: ${summary}` });
    this.browser.script?.endInstruction({ status, summary, values: {}, skill: replayed.skill.id, ...(Object.keys(replayed.params).length ? { skillParams: replayed.params } : {}), tier: 'A' });
    return {
      report: { status, summary },
      turns: 0,
      usage: { promptTokens: 0, completionTokens: 0, cachedTokens: 0 },
      timing: { totalMs: 0, modelMs: 0, toolMs: 0, modelCalls: 0, turns: [] },
      screenshots: [],
      skill: { listed: [replayed.skill.id], repaired: false, ...partial } as SkillRecord,
      assertions: stopped ? [] : replayedAssertions(replayed.skill, replayed.params, partial.failedAt),
      // Which way it missed, read back off the message the replay raised.
      ...(!stopped && kind ? { assertFailed: { kind, message: summary } } : {}),
    };
  }

  private async shutdown(): Promise<void> {
    await this.browser.close();
    this.server?.close();
    // Give the result frame time to flush before exiting. Stays a fixed
    // wait: what is being waited on is the OS draining this process's stdout
    // pipe, and node exposes no completion signal for that — process.exit()
    // truncates whatever is still buffered.
    await new Promise((r) => setTimeout(r, 150));
    process.exit(0);
  }
}

/**
 * Between-step hygiene: at a step boundary the page should be at rest, so a
 * still-open modal is debris from the previous step's recovery. Escape it
 * (bounded) before the next step's own skill replay, so the debris is not
 * charged to that step. Uses the ARIA-standard modal signal, never an app
 * selector; in-skill dialogs are unaffected because this runs only at the
 * boundary. Returns false when a dialog would not go.
 */
/** How long one Escape gets to take a modal off the screen before the next try. */
const DIALOG_CLOSE_MS = 250;

async function dismissBlockingDialogs(page: Page): Promise<boolean> {
  const blockers = page.locator('[role="dialog"], [aria-modal="true"]');
  const blocking = async () => (await blockers.count()) > 0 && (await blockers.first().isVisible().catch(() => false));
  for (let i = 0; i < 3 && (await blocking()); i++) {
    await page.keyboard.press('Escape');
    // The condition, not a fixed sleep: a dialog that goes on the first
    // Escape costs its own animation, and one that will not go still costs
    // no more than the old 250ms before the next attempt.
    await blockers
      .first()
      .waitFor({ state: 'hidden', timeout: DIALOG_CLOSE_MS })
      .catch(() => {});
  }
  return !(await blocking());
}

/** How long a step's end-url capture waits for a consumed url output to appear. */
const URL_OUTPUT_WAIT_MS = 5_000;
/** Backstop cadence for a url the app changes without raising a navigation. */
const URL_OUTPUT_POLL_MS = 500;

/**
 * The outputs a step's end url publishes, under the same rule buildFlow used
 * to mint the references — see urlOutputs. When a later step is known to
 * consume one of them (`wanted`), wait (bounded) for the URL to actually
 * carry it: an SPA can update its URL a beat after the page settles, and a
 * structural replay finishes inside that beat — fwod30 lost
 * {{03-open.url.q.id}} to a snapshot taken before Odoo's hash gained the
 * freshly minted id.
 */
export async function captureUrlOutputs(
  page: Page,
  wanted: Set<string> | undefined,
  stepId: string,
  runSpecific?: RunSpecific,
  visited?: readonly string[],
  routes?: Record<string, string>,
): Promise<Record<string, string>> {
  // A part the step minted from a url it VISITED (FlowStep.urlRoutes): its end
  // url's part when there is one, else the last url of the trail on the
  // recorded route — the shared visitedUrlPart, which the artifact calls too.
  // Never waited for: the end url is not where it lives.
  const fromTrail = (out: Record<string, string>, url: string): Record<string, string> => {
    // Always through visitedUrlPart, which the artifact calls too: an end url
    // part at the same label on ANOTHER route is not this output (vikunja
    // fwvk13 02-create ended on /projects/2/5; its url.p1 is the task's).
    for (const [key, route] of Object.entries(routes ?? {})) {
      if (!key.startsWith('url.')) continue;
      const value = visitedUrlPart(visited ?? [], url, key.slice('url.'.length), route);
      if (value) out[key] = value;
      else delete out[key];
    }
    return out;
  };
  const waitFor = wanted ? new Set([...wanted].filter((k) => !(routes && k in routes))) : undefined;
  let urlOuts = fromTrail(urlOutputs(page.url(), runSpecific, wanted), page.url());
  if (!waitFor?.size) return urlOuts;
  wanted = waitFor;
  const deadline = Date.now() + URL_OUTPUT_WAIT_MS;
  const arrived = (url: string) => {
    urlOuts = fromTrail(urlOutputs(url, runSpecific, wanted), url);
    return [...wanted!].every((k) => k in urlOuts);
  };
  while (!arrived(page.url()) && Date.now() < deadline) {
    // Wait on the url event, not on a clock: a route that lands 30ms after
    // the step is seen 30ms later, not at the next poll tick. The short
    // per-iteration budget is a backstop for a url the app rewrites without
    // a history entry, which raises no navigation event to wake us.
    await page
      .waitForURL((u) => arrived(u.toString()), { timeout: Math.min(URL_OUTPUT_POLL_MS, Math.max(1, deadline - Date.now())) })
      .catch(() => {});
  }
  const missing = [...wanted!].filter((k) => !(k in urlOuts));
  if (missing.length) console.error(`[flow] ${stepId}: url output(s) never appeared: ${missing.join(', ')} (url: ${page.url().slice(0, 160)})`);
  return urlOuts;
}

function listFlowsSummary() {
  return listFlows().map((f) => ({ name: f.name, origin: f.origin, steps: f.steps.length, vars: f.vars, created: f.provenance.created }));
}

type UsageLedger = Record<string, { promptTokens: number; completionTokens: number; cachedTokens: number; instructions: number }>;

/** Per-model token delta between two snapshots of the session's usage ledger, models with no activity omitted. */
/**
 * The url-provenance values earlier flow steps published this run
 * ({{sid.url.*}} parts — minted ids like a dashboard uid). Fed to compile as
 * slot-by-policy values so a repair's skill parameterises them instead of
 * baking this run's id into its template and steps.
 */
function provenanceValues(outputs: Record<string, Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [sid, vals] of Object.entries(outputs)) {
    for (const [name, value] of Object.entries(vals)) {
      if (name.startsWith('url.') && value) out[`${sid}.${name}`] = value;
    }
  }
  return out;
}

/**
 * The values behind the {{step.output}} references this flow step's
 * instruction/params carry (a ticket ref, a minted uid) — run-scoped by
 * definition, so compile slots them by policy too.
 */
function referencedValues(step: { instruction: string; params?: Record<string, string> }, outputs: Record<string, Record<string, string>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const text of [step.instruction, ...Object.values(step.params ?? {})]) {
    for (const m of text.matchAll(/\{\{([\w-]+)\.([\w.#-]+)\}\}/g)) {
      const v = lookupOutput(outputs, m[1], m[2]);
      if (v) out[`${m[1]}.${m[2]}`] = v;
    }
  }
  return out;
}

function diffUsageByModel(before: UsageLedger, after: UsageLedger): Record<string, { promptTokens: number; completionTokens: number; cachedTokens: number }> {
  const out: Record<string, { promptTokens: number; completionTokens: number; cachedTokens: number }> = {};
  for (const [model, u] of Object.entries(after)) {
    const b = before[model];
    const d = {
      promptTokens: u.promptTokens - (b?.promptTokens ?? 0),
      completionTokens: u.completionTokens - (b?.completionTokens ?? 0),
      cachedTokens: u.cachedTokens - (b?.cachedTokens ?? 0),
    };
    if (d.promptTokens || d.completionTokens || d.cachedTokens) out[model] = d;
  }
  return out;
}

/**
 * The checks a replayed assertion procedure made, as the `assert` result
 * lists them (loop.ts AssertionCheck): its wait_for steps with this run's
 * params filled in, the target as the step's first recorded locator. With
 * `failedAt` (1-based, the step the replay stopped at): the steps before it
 * held, that one did not, and the ones after it were never checked and are
 * not listed.
 */
function replayedAssertions(skill: Skill, params: Record<string, string>, failedAt?: number): AssertionCheck[] {
  const out: AssertionCheck[] = [];
  for (const [i, step] of skill.steps.entries()) {
    if (step.tool !== 'wait_for' || (failedAt !== undefined && i + 1 > failedAt)) continue;
    const args = step.args ?? {};
    const state = String(args.state);
    const first = step.locators?.target?.[0];
    let target: string | undefined;
    try {
      target = first ? fillParams(candidateExpr(first), params) : undefined;
    } catch {
      target = undefined;
    }
    out.push({
      state,
      ...(target ? { target } : {}),
      ...(typeof args.text === 'string' ? { text: fillParams(args.text, params) } : {}),
      ...(state === 'count' && typeof args.count === 'number' ? { count: args.count } : {}),
      held: failedAt === undefined || i + 1 < failedAt,
    });
  }
  return out;
}

function describeLearned(l: ReturnType<typeof learnFromInstruction>): string {
  if (!l) return 'nothing';
  const parts: string[] = [];
  if (l.outcome) parts.push(`${l.outcome.skill} ${l.outcome.ok ? 'replayed ok' : 'replay stopped part-way'} → ${l.outcome.status}`);
  if (l.compiled) parts.push(`stored ${l.compiled}${l.variantOf ? ` as a variant of ${l.variantOf}` : ''}`);
  if (l.merged) parts.push(`merged into ${l.merged}`);
  if (l.superseded) parts.push(`${l.superseded} superseded`);
  return parts.join('; ') || 'nothing';
}

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Anthropic speaks its own wire format; everything else is OpenAI-compatible. */
function build(config: ReturnType<typeof resolveProviderConfig>): Provider {
  return config.provider === 'anthropic' ? new AnthropicProvider(config) : new OpenAICompatProvider(config);
}

// --- entrypoint: node dist/daemon/server.js --session <name> [--headed] ---
const isMain = process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]));
if (isMain) {
  aliasLegacyEnv(); // honor legacy BROWSER_PILOT_* env vars (also inherited from the CLI) — see paths.ts
  const argv = process.argv.slice(2);
  const sessionIdx = argv.indexOf('--session');
  const session = validateSessionName(sessionIdx >= 0 ? argv[sessionIdx + 1] : 'default');
  const daemon = new Daemon({
    session,
    headed: argv.includes('--headed'),
    record: argv.includes('--record'),
    script: argv.includes('--script'),
    learn: argv.includes('--learn'),
  });
  daemon
    .listen()
    .then(() => {
      // parent (CLI) reads this line to know the pipe is ready when not detached
      process.stdout.write(`sitelooper daemon listening (session=${session}, pid=${process.pid})\n`);
    })
    .catch((err) => {
      process.stderr.write(`daemon failed to start: ${err?.message || err}\n`);
      process.exit(2);
    });
}
