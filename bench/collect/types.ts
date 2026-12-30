// The contract between the collector's orchestrator (bench/collect.ts) and its parts.
import type { BenchCase, BenchEcosystem, CaseSet, OsvEntry } from '../replay.js';

/** A case before the orchestrator gives it an id and its judging times. */
export type Draft = Omit<BenchCase, 'id' | 'hours'> & { hours?: number[] };

/** One package's malware reports at the pinned ossf/malicious-packages commit. */
export interface MaliciousEntry {
  ecosystem: BenchEcosystem;
  /** As OSV spells it. */
  name: string;
  osv: OsvEntry[];
  /** Versions the reports name (without npm's 0.0.1-security placeholders). */
  versions: string[];
  /** A report covers every version (range introduced: 0). */
  allVersions: boolean;
  /**
   * What the labels say before registry history is looked at: 'compromised' (DataDog lists the
   * versions, or the report says the package was compromised), 'created' (DataDog: every version
   * is malicious), or undefined (no label).
   */
  hint?: 'compromised' | 'created';
  /** tea.xyz token farming, SEO spam, "free spins" pages: reported apart from malware. */
  spam: boolean;
  /** Dependency-confusion probes and pentest packages (kam193 "PROBABLY_PENTEST", 99.x versions). */
  probe: boolean;
  /** The report text, for tagging (first 500 characters). */
  details: string;
  /** Set when it is one of the roadmap's incidents: a case must be made for exactly this version. */
  incident?: { title: string; version: string };
}

export interface Labels {
  pins: Record<string, string>;
  /** Sampled reports per ecosystem, with every incident's package included. */
  sampled: Record<BenchEcosystem, MaliciousEntry[]>;
  /** Whether any report at the pinned commit names this package (cheap: from the file listing). */
  flagged(ecosystem: BenchEcosystem, name: string): boolean;
  /** The reports for a flagged package, fetched on demand; undefined when it isn't flagged. */
  entry(ecosystem: BenchEcosystem, name: string): Promise<MaliciousEntry | undefined>;
}

export interface LegitOptions {
  window: { from: string; to: string };
  /** How many cases to draw. */
  n: number;
  seed: number;
}

/** Counts candidates dropped: (set, reason). */
export type Attrition = (set: CaseSet | string, reason: string, n?: number) => void;

export interface Collector {
  ecosystem: BenchEcosystem;
  /** Whether this collector answers this URL (a registry document pkgsniff asks for). */
  owns(url: string): boolean;
  /** The package a document URL is about, for the OSV lookup; undefined for other URLs. */
  nameOf(url: string): string | undefined;
  /**
   * The dataset's answer for a URL pkgsniff asked for: the registry's answer reduced to the
   * fields pkgsniff reads, NOT cut to any date (the replay does that). null: the registry
   * answers 404. Removed malicious releases are rebuilt from other sources where possible.
   */
  doc(url: string, labels: Labels): Promise<unknown>;
  /** Downloads in the 7 days before each `day` (YYYY-MM-DD); null when unknown. */
  downloads(asks: Array<{ name: string; day: string }>, labels: Labels): Promise<Array<number | null>>;
  /** Cache seed for build facts the adapter would otherwise read from an archive (crates). */
  seed?(name: string, version: string, labels: Labels): Promise<unknown>;
  /** Cases from the sampled malware reports, labelled with registry history. */
  malicious(entries: MaliciousEntry[], labels: Labels, drop: Attrition): Promise<Draft[]>;
  /** Releases of popular packages published in the window. */
  legitPopular(opts: LegitOptions, labels: Labels, drop: Attrition): Promise<Draft[]>;
  /** Brand-new packages first published in the window, still up and not flagged. */
  legitNew(opts: LegitOptions, labels: Labels, drop: Attrition): Promise<Draft[]>;
}

/** Publish window of the legitimate sets: 35-81 days before the freeze, inside crates.io's 90-day download history. */
export const WINDOW = { from: '2026-10-05T00:00:00Z', to: '2026-11-20T00:00:00Z' };
/** First malicious version published in this window (labels have had at least 30 days to settle). */
export const MALICIOUS_WINDOW = { from: '2025-01-01T00:00:00Z', to: '2026-11-25T00:00:00Z' };
/** Hours after publishing at which each set is judged. 744 h = 31 days: past the 30-day age rule. */
export const HOURS: Record<'malicious' | 'legit-popular' | 'legit-new', number[]> = {
  malicious: [1, 24],
  'legit-popular': [1, 24],
  'legit-new': [1, 24, 744],
};
