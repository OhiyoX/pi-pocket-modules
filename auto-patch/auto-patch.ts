/**
 * Re-applies its registered patches to Pi Pocket after an update replaces the files, takes any of them back again, and lists every patch's purpose, scope, and state on a page.
 *
 * Auto-patch: re-applies registered patches to Pi Pocket's files (drop-ins and the app itself) after an update replaces
 * them, can take each one back, and shows every patch's purpose, scope, and state on a page. A patch is only registered
 * if taking it back gives the file exactly as it was.
 */
import { Type } from "@earendil-works/pi-ai";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { existsSync, mkdirSync, readFileSync, readdirSync, watch, type FSWatcher } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { Web } from "./_pocket.d.ts";
import type { Edit, Patch, State } from "./auto-patch/patch.ts";

/**
 * The helper, imported afresh on every load. Pi Pocket gives a reloaded module an address of its own, but not the
 * files that module imports: a helper left at one address keeps the copy loaded first, even after the file is
 * replaced — an update that lands the entry before the helper poisons it for good. A fresh address each load costs a
 * few kilobytes and cannot go stale.
 */
const helper = await import(`./auto-patch/patch.ts?v=${Date.now()}`);
const {
    applyEdits,
    applyOne,
    conflictOf,
    editLines,
    firstMismatch,
    fitOf,
    inverseEdits,
    isReversible,
    readRegistry,
    revertOne,
    sha256,
    stateOf,
    writeRegistry,
} = helper;

/** The version of Pi Pocket's extension API this module is written for. */
export const pocketApi = 2;

/** A record whose target starts with this patches the running app's own files, wherever this end has it installed. */
const APP = "@app/";

/**
 * The running app's folder. The launcher starts the server as `<root>/src/server/main.ts`, so that path names the root on
 * every end (a container's `/app`, an npm install on Windows or in Termux); `<root>/bin/pi-pocket.js` is the same answer
 * when the server did not come from the launcher. `undefined` when neither is the app's folder.
 */
function appRootOf(): string | undefined {
    const entry = process.argv[1];

    if (entry === undefined) {
        return undefined;
    }

    const file = resolve(entry);
    const candidates = [
        /[/\\]src[/\\]server[/\\]main\.ts$/.test(file) ? dirname(dirname(dirname(file))) : undefined,
        /[/\\]bin[/\\]pi-pocket\.js$/.test(file) ? dirname(dirname(file)) : undefined,
    ].filter((each): each is string => each !== undefined);

    return candidates.find((root) => existsSync(join(root, "src", "server", "main.ts")));
}

/** A patch with what the page and the tool need on top: where its file stands now. */
export interface Row extends Patch {
    state: State;
    /** The drop-in file itself. */
    file: string;
    current?: string;
    /** Whether taking this patch back gives the file exactly as it was; `undefined` when it cannot be told now. */
    reversible?: boolean;
    /** How many replacements the patch makes. */
    count: number;
    /** Backup copies kept for this file. */
    backups: number;
    /** Where each replacement lands in the file now: its line, how often it appears, and both sides of it. */
    edits: { line?: number; count: number; preview: string; old: string; new: string }[];
    /** The first replacement that no longer fits, when one does not. */
    mismatch?: { index: number; preview: string; count: number };
}

interface Answer {
    at: number;
    from: string;
    error?: string;
    patches: Row[];
}

/** A file takes one patch: the edits are exact strings, and two records would fight over them. */
export default function createAutoPatch(
    host: { readonly dataDir: string },
    web: Web,
) {
    const dir = join(host.dataDir, "auto-patch");
    const extensions = join(host.dataDir, "extensions");
    const registryFile = join(dir, "patches.json");

    mkdirSync(dir, { recursive: true });

    /**
     * A patch's file: `name` is the module's `name.ts`, a name with a slash is another file of the module
     * (`subscription-usage/look.css`), and `@app/...` is a file of the running app itself
     * (`@app/src/server/hooks.ts`). The folder watcher does not reach into a module's folder or the app, so such a
     * patch is put back when the module's `.ts` changes (a gallery update), at load, or when the recipes change.
     */
    const appRoot = appRootOf();
    const fileOf = (target: string) =>
        target.startsWith(APP)
            ? join(appRoot ?? extensions, target.slice(APP.length))
            : join(extensions, target.includes("/") ? target : `${target}.ts`);

    const rows = (): Answer => {
        const { registry, error } = readRegistry(registryFile);

        return {
            at: Date.now(),
            from: extensions,
            ...(error === undefined ? {} : { error }),
            patches: registry.patches.map((patch) => {
                const file = fileOf(patch.extension);
                // One read: the sha and the text must describe the same file.
                const text = existsSync(file) ? readFileSync(file, "utf8") : undefined;
                const current = text === undefined ? undefined : sha256(text);
                const state = stateOf(patch, text);
                const fit = text === undefined ? undefined : fitOf(text, patch.edits);
                // An applied record's old text is gone: show where its new text sits instead.
                const edits =
                    text === undefined
                        ? []
                        : editLines(text, fit === "applied" ? inverseEdits(patch.edits) : patch.edits);
                const mismatch =
                    state === "foreign" && text !== undefined ? firstMismatch(text, patch.edits) : undefined;
                // Reversible on this text: its own edits go in and come back, whatever else the file holds.
                const reversible =
                    text === undefined || state === "other" || fit === "foreign"
                        ? undefined
                        : isReversible(text, patch.edits) === true;

                return {
                    ...patch,
                    state,
                    file,
                    current,
                    count: patch.edits.length,
                    backups: text === undefined ? 0 : backupsOf(file),
                    reversible,
                    edits: edits.map((each, index) => ({
                        ...each,
                        preview: previewOf(patch.edits[index]!.old),
                        old: patch.edits[index]!.old,
                        new: patch.edits[index]!.new,
                    })),
                    ...(mismatch === undefined
                        ? {}
                        : {
                              mismatch: {
                                  index: mismatch.index,
                                  preview: previewOf(mismatch.edit.old),
                                  count: mismatch.count,
                              },
                          }),
                };
            }),
        };
    };

    /**
     * The version of the app this end runs, named on a record whose hashes were worked out here. Two ends on different
     * versions still share the recipes; each says which version its `base` and `result` describe.
     */
    const appVersion = (() => {
        try {
            return appRoot === undefined
                ? undefined
                : (JSON.parse(readFileSync(join(appRoot, "package.json"), "utf8")) as { version?: string })
                      .version;
        } catch {
            return undefined;
        }
    })();

    /** How many backups this file has: the newest few are kept, so this stays small. */
    const backupsOf = (file: string): number => {
        try {
            return readdirSync(join(dir, "backup")).filter((name) =>
                name.startsWith(`${basename(file)}.`),
            ).length;
        } catch {
            return 0;
        }
    };

    /**
     * Apply every record that is ready now, or only `id`. A written file is recorded in the registry, so the page
     * shows when it happened and what did it.
     */
    const apply = (by: string, id?: string, tell = true): Answer => {
        const { registry } = readRegistry(registryFile);
        let wrote = false;

        for (const patch of registry.patches) {
            if (id !== undefined && patch.id !== id) {
                continue;
            }

            // Asking for this record by name is the way back from a failed write, and it turns the record on: a
            // reverted patch is off, and applying it again is what a person means.
            if (id !== undefined) {
                if (patch.failed !== undefined) {
                    delete patch.failed;
                    wrote = true;
                }

                if (patch.off === true) {
                    patch.off = false;
                    wrote = true;
                }
            }

            const file = fileOf(patch.extension);
            const text = existsSync(file) ? readFileSync(file, "utf8") : undefined;

            // A record made on another end, or before this one named its version: name it here, so the page can say
            // which version its edits were checked on.
            if (patch.appVersion !== appVersion && appVersion !== undefined && text !== undefined) {
                if (fitOf(text, patch.edits) !== "foreign") {
                    patch.appVersion = appVersion;
                    wrote = true;
                }
            }

            // Only text this record has not written is written, so our own write never starts another one.
            if (text === undefined || stateOf(patch, text) !== "ready") {
                continue;
            }

            const done = attempt(() => applyOne(fileOf(patch.extension), patch, dir, by));

            if (done.state === "applied") {
                patch.lastAppliedAt = new Date().toISOString();
                patch.lastAppliedBy = by;
                wrote = true;
            } else if (done.why !== undefined) {
                // A write that came out wrong is not tried again and again: the record stays out of the way.
                patch.failed = done.why;
                wrote = true;
            }
        }

        if (wrote) {
            writeRegistry(registryFile, registry);
        }

        return tell ? announce(rows()) : rows();
    };

    /**
     * Take patches back out, all of them or only `id`. A reverted patch is turned off, or the next load puts it back;
     * `apply` turns it on again.
     */
    const revert = (by: string, id?: string): Answer => {
        const { registry } = readRegistry(registryFile);
        let wrote = false;

        for (const patch of registry.patches) {
            if (id !== undefined && patch.id !== id) {
                continue;
            }

            const file = fileOf(patch.extension);

            if (!existsSync(file) || stateOf(patch, readFileSync(file, "utf8")) !== "applied") {
                continue;
            }

            const done = attempt(() => revertOne(fileOf(patch.extension), patch, dir, by));

            if (done.state === "ready") {
                patch.off = true;
                patch.lastRevertedAt = new Date().toISOString();
                patch.lastRevertedBy = by;
                delete patch.failed;
                wrote = true;
            } else if (done.why !== undefined) {
                patch.failed = done.why;
                wrote = true;
            }
        }

        if (wrote) {
            writeRegistry(registryFile, registry);
        }

        return announce(rows());
    };

    /** A record's switch: off never applies. Turning one on applies it at once, so a button is enough. */
    const toggle = (id: string, off: boolean): Answer => {
        const { registry } = readRegistry(registryFile);
        const found = registry.patches.find((patch) => patch.id === id);

        if (found === undefined) {
            throw web.error(404, `there is no patch ${id}`);
        }

        found.off = off;
        writeRegistry(registryFile, registry);

        return off ? announce(rows()) : apply("page", id);
    };

    /** Tell the open pages how things stand now. Nothing else keeps the page live. */
    const announce = (answer: Answer): Answer => {
        web.send("patches", answer);

        return answer;
    };

    web.route("GET", "state", () => rows());
    web.route("POST", "rescan", () => apply("rescan"));
    web.route("POST", "apply", ({ body }) => {
        const id = (body as { id?: unknown }).id;

        return apply("page", typeof id === "string" && id !== "" ? id : undefined);
    });
    web.route("POST", "revert", ({ body }) => {
        const id = (body as { id?: unknown }).id;

        return revert("page", typeof id === "string" && id !== "" ? id : undefined);
    });
    web.route("POST", "toggle", ({ body }) => {
        const { id, off } = body as { id?: unknown; off?: unknown };

        if (typeof id !== "string" || typeof off !== "boolean") {
            throw web.error(400, "toggle needs an id and off");
        }

        return toggle(id, off);
    });

    // A drop-in that the gallery replaces is a file that changes: the watcher is what puts the patches back.
    let timer: ReturnType<typeof setTimeout> | undefined;
    let watcher: FSWatcher | undefined;
    const applyQuietly = (by: string, tell = true) => {
        try {
            apply(by, undefined, tell);
        } catch (error) {
            // A failed write must not take the module down with it: the page still shows every state.
            console.error("auto-patch:", error instanceof Error ? error.message : error);
        }
    };

    if (existsSync(extensions)) {
        watcher = watch(extensions, { persistent: false }, () => {
            clearTimeout(timer);
            timer = setTimeout(() => applyQuietly("watch"), 500);
        });
    }

    // The registry is the recipes, and an updater may write it from the repository: apply what it now says. Applying
    // writes the registry back with its state, so only a change to the recipes starts an apply, or it would loop on its
    // own write.
    let recipes = recipeSignature(readRegistry(registryFile).registry);
    const registryWatcher = watch(dir, { persistent: false }, (_event, changed) => {
        if (`${changed ?? ""}` !== "patches.json") return;

        const now = recipeSignature(readRegistry(registryFile).registry);
        if (now === recipes) return;

        recipes = now;
        clearTimeout(timer);
        timer = setTimeout(() => {
            recipes = recipeSignature(readRegistry(registryFile).registry);
            applyQuietly("registry");
        }, 500);
    });

    // At load the module has no pages yet: the app drops what it sends now, so it sends nothing.
    applyQuietly("start", false);

    web.onDispose(() => {
        clearTimeout(timer);
        watcher?.close();
        registryWatcher.close();
    });

    const autoPatch = defineTool({
        name: "auto_patch",
        description:
            "Manage the patches that auto-patch re-applies to Pi Pocket: list them with their state, add one (edits are exact strings), apply, revert, remove, or put one in a group. A file takes one patch; `extension` is a drop-in module's name, a file in its folder such as `name/look.css`, or a file of the app itself such as `@app/src/server/hooks.ts`. Every patch must be reversible: taking it back must give the file as it was. `group` is only a heading on the page: patches with the same group share one section there, and it changes nothing about how they apply.",
        parameters: Type.Object({
            action: Type.Union([
                Type.Literal("list"),
                Type.Literal("add"),
                Type.Literal("apply"),
                Type.Literal("revert"),
                Type.Literal("remove"),
                Type.Literal("group"),
            ]),
            id: Type.Optional(Type.String({ description: "The patch's id; for add, the id to write or replace" })),
            extension: Type.Optional(
                    Type.String({
                        description:
                            "The file to patch: a drop-in module's name without .ts, a file in its folder (name/look.css), or a file of the app itself (@app/src/server/hooks.ts)",
                    }),
                ),
            platform: Type.Optional(
                Type.String({
                    description:
                        "The one system this patch is for (win32, linux, darwin); other systems leave the file alone",
                }),
            ),
            purpose: Type.Optional(Type.String({ description: "Why this patch exists, in one sentence" })),
            group: Type.Optional(
                Type.String({
                    description:
                        "A heading on the Patches page: records with the same group share one section. For add, the group it starts in; for group, the heading to set, or an empty string to take it out of one",
                }),
            ),
            scope: Type.Optional(
                Type.Union([
                    Type.String({ description: "What it changes; lines or ; separated" }),
                    Type.Array(Type.String()),
                ]),
            ),
            edits: Type.Optional(
                Type.Union([
                    Type.String({ description: 'JSON array of {"old","new"} objects' }),
                    Type.Array(Type.Object({ old: Type.String(), new: Type.String() })),
                ]),
            ),
        }),
        replay: "unsafe",
        execute: async (args) => ({ output: [{ type: "text" as const, text: run(args) }] }),
    });

    const run = (args: {
        action: "list" | "add" | "apply" | "revert" | "remove" | "group";
        id?: string;
        extension?: string;
        platform?: string;
        group?: string;
        purpose?: string;
        scope?: string | string[];
        edits?: string | Edit[];
    }): string => {
        const { registry, error } = readRegistry(registryFile);

        if (args.action === "list") {
            const lines = rows().patches.map(
                (row) =>
                    `${row.id} | ${row.extension} | ${row.state} | ${row.group === undefined ? "-" : row.group} | ${row.purpose}`,
            );

            return [
                ...(error === undefined ? [] : [error]),
                ...(lines.length === 0 ? ["no patches"] : lines),
            ].join("\n");
        }

        if (args.action === "group") {
            if (args.id === undefined) {
                return "group needs an id and the group to set";
            }

            const patch = registry.patches.find((each) => each.id === args.id);

            if (patch === undefined) {
                return `there is no patch ${args.id}`;
            }

            const name = (args.group ?? "").trim();

            if (name === "") {
                delete patch.group;
            } else {
                patch.group = name;
            }

            writeRegistry(registryFile, { version: 1, patches: registry.patches });

            return `${patch.id} | group ${patch.group ?? "(none)"}`;
        }

        if (args.action === "apply") {
            const answer = apply("tool", args.id);

            return answer.patches
                .filter((row) => args.id === undefined || row.id === args.id)
                .map((row) => `${row.id} | ${row.state}`)
                .join("\n");
        }

        if (args.action === "revert") {
            const answer = revert("tool", args.id);

            return answer.patches
                .filter((row) => args.id === undefined || row.id === args.id)
                .map((row) => `${row.id} | ${row.state}`)
                .join("\n");
        }

        if (args.action === "remove") {
            if (args.id === undefined) {
                return "remove needs an id";
            }

            const kept = registry.patches.filter((patch) => patch.id !== args.id);

            if (kept.length === registry.patches.length) {
                return `there is no patch ${args.id}`;
            }

            writeRegistry(registryFile, { version: 1, patches: kept });

            return `removed ${args.id}; its file is left as it is`;
        }

        // add
        const id = args.id ?? args.extension;
        const extension = args.extension;
        const purpose = args.purpose;

        if (id === undefined || extension === undefined || purpose === undefined) {
            return "add needs id (or extension), extension, purpose, and edits";
        }

        const file = fileOf(extension);

        if (!existsSync(file)) {
            return `there is no ${extension} to patch at ${file}`;
        }

        const edits = parseEdits(args.edits);

        if (typeof edits === "string") {
            return edits;
        }

        const named = registry.patches.find(
            (each) => each.id === id && each.extension !== extension,
        );

        if (named !== undefined) {
            return `the id ${id} already names the patch for ${named.extension}; use another id`;
        }

        const scope = parseScope(args.scope);
        const source = readFileSync(file, "utf8");
        // Every patch must be reversible: taking it back has to give this file as it was.
        const reversible = isReversible(source, edits);

        if (reversible !== true) {
            return `the edits do not make a reversible patch of ${extension}: ${reversible}. Each edit's old text must appear once (or its new text, when the file already holds it), and taking it back must give the file as it was.`;
        }

        const pending = edits.filter((edit) => source.split(edit.new).length - 1 !== 1);
        const edited = applyEdits(source, pending);

        if (!edited.ok) {
            return `the edits do not fit ${extension} now: ${edited.why}`;
        }

        const patch: Patch = {
            id,
            extension,
            ...(args.platform === undefined ? {} : { platform: args.platform }),
            ...(args.group === undefined || args.group.trim() === "" ? {} : { group: args.group.trim() }),
            ...(appVersion === undefined ? {} : { appVersion }),
            purpose,
            scope,
            base: sha256(source),
            result: sha256(edited.text),
            edits,
        };
        const clash = conflictOf(registry, patch);

        if (clash !== undefined) {
            return `${clash.id} already replaces the same text in ${clash.extension}; one piece of text takes one record`;
        }

        const kept = registry.patches.filter((each) => each.id !== id);

        writeRegistry(registryFile, { version: 1, patches: [...kept, patch] });

        const done = applyOne(file, patch, dir, "tool");

        if (done.state === "applied") {
            patch.lastAppliedAt = new Date().toISOString();
            patch.lastAppliedBy = "tool";
            writeRegistry(registryFile, { version: 1, patches: [...kept, patch] });
        }

        const after = rows().patches.find((row) => row.id === id);

        return `${id} | ${extension} | ${after?.state ?? done.state} | base ${patch.base.slice(0, 8)} → result ${patch.result.slice(0, 8)}${done.why === undefined ? "" : ` | ${done.why}`}`;
    };

    web.client("auto-patch", { access: "owner" });

    return defineExtension({ name: "auto-patch", tools: [autoPatch] });
}

/**
 * One write, with the file system's refusal (a read-only `/app`, say) turned into the record's reason, not a crash that
 * leaves the page guessing.
 */
function attempt(run: () => { state: State; why?: string }): { state: State; why?: string } {
    try {
        return run();
    } catch (error) {
        return { state: "failed", why: error instanceof Error ? error.message : String(error) };
    }
}

/** What the recipes say, without the state that applying one writes: ids, targets, and edits. */function recipeSignature(registry: { patches: Patch[] }): string {
    return registry.patches
        .map(
            (patch) =>
                `${patch.id}|${patch.extension}|${patch.base}|${patch.off === true ? "off" : "on"}|${JSON.stringify(patch.edits)}`,
        )
        .join("\n");
}

/** The first line of an edit's text, short enough for one row. */
function previewOf(old: string): string {
    const line = old.split("\n")[0]!.trim();

    return line.length <= 80 ? line : `${line.slice(0, 79)}…`;
}

/** The edits as a list, or the reason they cannot be read. */
function parseEdits(raw: string | Edit[] | undefined): Edit[] | string {
    if (raw === undefined) {
        return "add needs edits";
    }

    if (Array.isArray(raw)) {
        return raw.length === 0 ? "add needs at least one edit" : raw;
    }

    try {
        const parsed = JSON.parse(raw) as unknown;

        if (!Array.isArray(parsed) || parsed.length === 0) {
            return "edits is a JSON array of {\"old\",\"new\"} objects, and it is empty";
        }

        return parsed.every((each) => typeof each?.old === "string" && typeof each?.new === "string")
            ? (parsed as Edit[])
            : "every edit needs old and new as strings";
    } catch (error) {
        return `edits is not JSON: ${error instanceof Error ? error.message : String(error)}`;
    }
}

function parseScope(raw: string | string[] | undefined): string[] {
    if (raw === undefined) {
        return [];
    }

    if (Array.isArray(raw)) {
        return raw.filter((each) => each.trim() !== "");
    }

    return raw
        .split(/[;\n]/)
        .map((each) => each.trim())
        .filter((each) => each !== "");
}
