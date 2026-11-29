/**
 * The model behind auto-patch, with the file system and nothing else: a patch record, the state of the file it
 * patches, the exact string edits it makes, the write that keeps a way back, and the write that takes an edit out
 * again — every patch must come back to the file it started from.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

/** A fixed replacement: `old` must appear exactly once in the file. */
export interface Edit {
    old: string;
    new: string;
}

/** One registered patch: what it is for, where it goes, and the text it replaces. */
export interface Patch {
    id: string;
    /**
     * The file it patches: a drop-in module's name without ".ts", a file in a module's folder (`name/look.css`), or
     * a file of the running app itself (`@app/src/server/hooks.ts`).
     */
    extension: string;
    /** The one system this patch is for, when it is for one (`win32`, `linux`): other systems leave the file alone. */
    platform?: string;
    /** A heading on the Patches page: records with the same group share one section, and those without one come last. */
    group?: string;
    /**
     * The app version this record's `base` and `result` were worked out on. Two ends on different versions share the
     * recipes; each hashes its own file and says which version that was.
     */
    appVersion?: string;
    purpose: string;
    scope: string[];
    /** SHA-256 of the file when this record was made, for the page: a file may hold several records, so no hash is its state. */
    base?: string;
    /** SHA-256 of the file just after this record was applied, when it was: history, not a state to compare. */
    result?: string;
    edits: Edit[];
    off?: boolean;
    /** Why the last write did not come out as `result`: set while the record stays out of the way. */
    failed?: string;
    lastAppliedAt?: string;
    lastAppliedBy?: string;
    lastRevertedAt?: string;
    lastRevertedBy?: string;
}

export interface Registry {
    version: 1;
    patches: Patch[];
}

/** Where a record stands against the file as it is now. */
export type State = "applied" | "ready" | "foreign" | "disabled" | "failed" | "missing" | "other";

/** How many backups of one file are kept. */
const KEEP_BACKUPS = 3;

export function sha256(text: string): string {
    return createHash("sha256").update(text).digest("hex");
}

/**
 * How one record stands against the text as it is now. A file may hold several records: each is read on its own, by
 * whether its edits' new text is in the file (applied), its old text is (ready), or one of each (partial).
 */
export function fitOf(source: string, edits: Edit[]): "applied" | "ready" | "partial" | "foreign" {
    let applied = 0;
    let ready = 0;
    let unknown = 0;

    for (const edit of edits) {
        // The new text first: an edit often keeps its old text inside the new one, so the patched file holds both.
        if (source.split(edit.new).length - 1 === 1) {
            applied += 1;
        } else if (source.split(edit.old).length - 1 === 1) {
            ready += 1;
        } else {
            unknown += 1;
        }
    }

    if (unknown > 0) {
        return "foreign";
    }

    return applied === 0 ? "ready" : ready === 0 ? "applied" : "partial";
}

/** A record that is turned off never applies, whatever state its file is in. */
export function stateOf(
    patch: Patch,
    current: string | undefined,
    platform: string = process.platform,
): State {
    // A patch written for one system has nothing to say about another: it never writes or takes back a file here.
    if (patch.platform !== undefined && patch.platform !== platform) {
        return "other";
    }

    if (current === undefined) {
        return "missing";
    }

    if (patch.failed !== undefined) {
        return "failed";
    }

    if (patch.off === true) {
        return "disabled";
    }

    const fit = fitOf(current, patch.edits);

    return fit === "partial" ? "ready" : fit;
}

/** The patched text, or the reason the edits do not fit this file. */
export function applyEdits(
    source: string,
    edits: Edit[],
): { ok: true; text: string } | { ok: false; why: string } {
    let text = source;

    for (const edit of edits) {
        const found = text.split(edit.old).length - 1;

        if (found !== 1) {
            return {
                ok: false,
                why: `"${edit.old.slice(0, 40)}…" appears ${found} times, and it must appear 1 time`,
            };
        }

        text = text.replace(edit.old, edit.new);
    }

    return { ok: true, text };
}

/** The same edits, backwards: what takes the patched file back to the one it came from. */
export function inverseEdits(edits: Edit[]): Edit[] {
    // Reverse order: each edit takes back what the one before it made.
    return [...edits].reverse().map((edit) => ({ old: edit.new, new: edit.old }));
}

/**
 * A file that is neither a record's base nor its result, taken as one its edits describe: another end's copy, or a
 * version the record was not made on. `{ base, result }` are the hashes this file gives, `patched` says which side it
 * fits, or `undefined` when it fits neither — its `old` text once each, or its `new` text once each.
 */
export function adoptHashes(
    text: string,
    edits: Edit[],
): { base: string; result: string; patched: boolean } | undefined {
    const fits = (candidate: Edit[]) => candidate.every((edit) => text.split(edit.old).length - 1 === 1);

    // Already patched first: an edit's `new` text often holds its own `old` text, so both sides can fit one file.
    if (fits(inverseEdits(edits))) {
        let source = text;

        for (const edit of [...edits].reverse()) {
            source = source.replace(edit.new, edit.old);
        }

        return { base: sha256(source), result: sha256(text), patched: true };
    }

    if (!fits(edits)) {
        return undefined;
    }

    const edited = applyEdits(text, edits);

    return edited.ok ? { base: sha256(text), result: sha256(edited.text), patched: false } : undefined;
}

/**
 * Whether a record can be applied and taken back exactly on this text, on its own among the records a file may hold:
 * every edit it has not made yet fits once, and every edit it made comes back once. `true`, or why it cannot.
 */
export function isReversible(source: string, edits: Edit[]): true | string {
    const fit = fitOf(source, edits);

    if (fit === "foreign") {
        return "the text it replaces is in the file neither as it was nor as this patch leaves it";
    }

    // The un-applied side, whatever side the file is on now.
    let base = source;

    if (fit !== "ready") {
        for (const edit of [...edits].reverse()) {
            if (base.split(edit.new).length - 1 !== 1) {
                return `"${edit.new.slice(0, 40)}…" appears more than once in the file, so taking this patch back cannot know which one it made`;
            }

            base = base.replace(edit.new, edit.old);
        }
    }

    let applied = base;

    for (const edit of edits) {
        if (applied.split(edit.new).length - 1 === 1) {
            continue;
        }

        if (applied.split(edit.old).length - 1 !== 1) {
            return `"${edit.old.slice(0, 40)}…" is in the file neither as it was nor as this patch leaves it`;
        }

        applied = applied.replace(edit.old, edit.new);
    }

    let back = applied;

    for (const edit of [...edits].reverse()) {
        if (back.split(edit.new).length - 1 !== 1) {
            return `it cannot be taken back: "${edit.new.slice(0, 40)}…" appears more than once once applied`;
        }

        back = back.replace(edit.new, edit.old);
    }

    if (back !== base) {
        return "it cannot be taken back: the edits do not give the file as it was";
    }

    // A file that is already patched must be the one these edits produce, not a copy of it twice.
    return fit === "ready" || applied === source ? true : "the file holds these edits more than once";
}

/** The first edit that no longer fits the file, and where the ones that do fit sit. */
export interface Mismatch {
    index: number;
    edit: Edit;
    /** How many times the edit's `old` appears: 0 or more than 1 means it does not fit. */
    count: number;
    /** The 1-based line where `old` starts, when it appears at all. */
    line?: number;
}

/** Where one edit lands in a file as it is now. */
export function editLines(
    source: string,
    edits: Edit[],
): { line?: number; count: number }[] {
    return edits.map((edit) => {
        const count = source.split(edit.old).length - 1;

        return { count, ...(count === 0 ? {} : { line: lineOf(source, edit.old) }) };
    });
}

/** The first edit that does not appear exactly once, so a person can see which one broke. */
export function firstMismatch(source: string, edits: Edit[]): Mismatch | undefined {
    for (const [index, edit] of edits.entries()) {
        const count = source.split(edit.old).length - 1;

        if (count !== 1) {
            return { index, edit, count, ...(count === 0 ? {} : { line: lineOf(source, edit.old) }) };
        }
    }

    return undefined;
}

/** The 1-based line of a text's first occurrence. */
function lineOf(source: string, text: string): number {
    return source.slice(0, source.indexOf(text)).split("\n").length;
}

/**
 * Another record that would fight this one: the same file and the same text to replace, where both are on. A file may
 * hold several records; one piece of text takes one record.
 */
export function conflictOf(registry: Registry, patch: Patch): Patch | undefined {
    const anchors = new Set(patch.edits.map((edit) => edit.old));

    return registry.patches.find(
        (each) =>
            each.id !== patch.id &&
            each.extension === patch.extension &&
            each.off !== true &&
            each.platform === patch.platform &&
            each.edits.some((edit) => anchors.has(edit.old)),
    );
}

/** The registry on disk; a missing file is an empty one, and a broken one says why. */
export function readRegistry(file: string): { registry: Registry; error?: string } {
    if (!existsSync(file)) {
        return { registry: { version: 1, patches: [] } };
    }

    try {
        const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<Registry>;
        const found = Array.isArray(parsed.patches) ? parsed.patches : [];
        const patches = found.filter(isPatch);
        const dropped = found.length - patches.length;

        return {
            registry: { version: 1, patches },
            // A record a person edited by hand can lose a field: it is left out, and the page says so.
            ...(dropped === 0
                ? {}
                : { error: `${dropped} record${dropped === 1 ? "" : "s"} in patches.json ${dropped === 1 ? "is" : "are"} missing a field, and ${dropped === 1 ? "was" : "were"} left out` }),
        };
    } catch (error) {
        return {
            registry: { version: 1, patches: [] },
            error: `patches.json could not be read as JSON: ${
                error instanceof Error ? error.message : String(error)
            }`,
        };
    }
}

export function writeRegistry(file: string, registry: Registry): void {
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, `${JSON.stringify(registry, null, 2)}\n`);
}

/**
 * Apply one record to one file. A file that is already the record's result is left alone, so our own writes never
 * start another one. A write that does not come out as the record's result goes back from the backup.
 */
export function applyOne(
    file: string,
    patch: Patch,
    dir: string,
    by: string,
): { state: State; why?: string } {
    if (!existsSync(file)) {
        return { state: "missing" };
    }

    const source = readFileSync(file, "utf8");
    const state = stateOf(patch, source);

    if (state === "applied") {
        return { state };
    }

    if (state !== "ready") {
        return {
            state,
            why:
                state === "disabled"
                    ? "this patch is turned off"
                    : "the text this patch replaces is in the file neither as it was nor as this patch leaves it: the upstream version changed, so it needs a new record",
        };
    }

    // Only what this record has not written yet: another record may already have put part of the file in place.
    const pending = patch.edits.filter((edit) => source.split(edit.new).length - 1 !== 1);
    const edited = applyEdits(source, pending);

    if (!edited.ok) {
        return { state: "foreign", why: edited.why };
    }

    const backup = keepBackup(file, source, dir, by);
    const temp = `${file}.tmp-${process.pid}`;

    try {
        writeFileSync(temp, edited.text);
        renameSync(temp, file);

        if (fitOf(readFileSync(file, "utf8"), patch.edits) !== "applied") {
            restoreFile(backup, file);

            return {
                state: "failed",
                why: `the write did not come out as this patch, so the file was restored from ${basename(backup)}`,
            };
        }
    } catch (error) {
        restoreFile(backup, file);
        throw error;
    }

    return { state: "applied" };
}

/**
 * Take one record's edit back out of one file. Only a file that is the record's result is written, and the write must
 * come out as the record's base, or the file goes back from the backup.
 */
export function revertOne(
    file: string,
    patch: Patch,
    dir: string,
    by: string,
): { state: State; why?: string } {
    if (!existsSync(file)) {
        return { state: "missing" };
    }

    const source = readFileSync(file, "utf8");
    const state = stateOf(patch, source);

    if (state === "ready") {
        return { state, why: "the file is already as it was before this patch" };
    }

    if (state !== "applied") {
        return { state, why: "this patch is not in the file now" };
    }

    // Take back only the edits this record made, newest first: another record's text may sit beside them.
    let text = source;

    for (const edit of [...patch.edits].reverse()) {
        if (text.split(edit.new).length - 1 === 1) {
            text = text.replace(edit.new, edit.old);
        }
    }

    const backup = keepBackup(file, source, dir, by);
    const temp = `${file}.tmp-${process.pid}`;

    try {
        writeFileSync(temp, text);
        renameSync(temp, file);

        if (fitOf(readFileSync(file, "utf8"), patch.edits) !== "ready") {
            restoreFile(backup, file);

            return {
                state: "failed",
                why: `taking the patch back did not give the file as it was, so it was restored from ${basename(backup)}`,
            };
        }
    } catch (error) {
        restoreFile(backup, file);
        throw error;
    }

    return { state: "ready" };
}

/** A record with every field the rest of the code reads. */
function isPatch(value: unknown): value is Patch {
    const patch = value as Partial<Patch>;

    return (
        typeof patch?.id === "string" &&
        patch.id !== "" &&
        typeof patch.extension === "string" &&
        patch.extension !== "" &&
        typeof patch.purpose === "string" &&
        // base and result are history now: a record is its edits, so they may be missing.
        (patch.base === undefined || typeof patch.base === "string") &&
        (patch.result === undefined || typeof patch.result === "string") &&
        Array.isArray(patch.scope) &&
        patch.scope.every((line) => typeof line === "string") &&
        Array.isArray(patch.edits) &&
        patch.edits.length > 0 &&
        patch.edits.every(
            (edit) => typeof edit?.old === "string" && typeof edit?.new === "string",
        ) &&
        (patch.platform === undefined || typeof patch.platform === "string") &&
        (patch.off === undefined || typeof patch.off === "boolean") &&
        (patch.failed === undefined || typeof patch.failed === "string") &&
        (patch.lastRevertedAt === undefined || typeof patch.lastRevertedAt === "string")
    );
}

/** Copy the file into the backup folder, keeping the newest few. */
function keepBackup(file: string, text: string, dir: string, by: string): string {
    const folder = join(dir, "backup");

    mkdirSync(folder, { recursive: true });

    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const backup = join(folder, `${basename(file)}.${stamp}.${by}.bak`);

    writeFileSync(backup, text);

    const older = readdirSync(folder)
        .filter((name) => name.startsWith(`${basename(file)}.`) && name.endsWith(".bak"))
        .sort();

    for (const name of older.slice(0, Math.max(0, older.length - KEEP_BACKUPS))) {
        rmSync(join(folder, name), { force: true });
    }

    return backup;
}

function restoreFile(backup: string, file: string): void {
    writeFileSync(file, readFileSync(backup));
}
