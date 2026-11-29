// Auto-patch's browser module: the Patches page. It shows every registered patch — what it is for, which drop-in it
// patches, where it stands, and what went wrong — and it follows the server: a patch that the watcher puts back shows
// up here without a reload. Controls and colours are the app's own, and so is the density: spacing follows --space-x/y.

export const pocketApi = 1;

/** A plaster with a seam: a patch put back on, as a 24×24 stroked path like the app's own icons (`diff` is the app's). */
const PLASTER = "M14 4.4a2 2 0 012.8 0l2.8 2.8a2 2 0 010 2.8l-9 8.6a2 2 0 01-2.8 0l-2.8-2.8a2 2 0 010-2.8zM9.4 9.4l5.2 5.2";

/** How each state looks: the app's own words for it, and the token that colours it. */
const STATES = {
    applied: { word: "applied", colour: "var(--ok)" },
    ready: { word: "ready", colour: "var(--warn)" },
    foreign: { word: "foreign", colour: "var(--err)" },
    failed: { word: "failed", colour: "var(--err)" },
    disabled: { word: "off", colour: "var(--muted)" },
    missing: { word: "missing", colour: "var(--muted)" },
    other: { word: "other system", colour: "var(--muted)" },
};

/** What the state means, in one line. */
const SENTENCES = {
    applied: "Its edits are in the file.",
    ready: "The text this patch replaces is in the file as it was: it is put back within a second.",
    disabled: "This patch is not applied while it is off.",
    missing: "The patched module is not in the drop-in folder any more.",
    other: "This patch is for another system, so this end leaves the file alone.",
};

/**
 * What the state means for this record, in words that stay true: a `foreign` record may still have all its edits, and a
 * `failed` record knows why. The server sends `mismatch` and `failed` for exactly these cases.
 */
export function stateNote(patch) {
    if (patch.state === "foreign") {
        if (patch.mismatch) {
            const times =
                patch.mismatch.count === 0 ? "no longer appears" : `appears ${patch.mismatch.count} times`;

            return `Edit ${patch.mismatch.index + 1} (${patch.mismatch.preview}) ${times} in the file now, so it no longer fits. Register the patch again from the upstream file, with the same id.`;
        }

        return "The text this patch replaces is in the file neither as it was nor as this patch leaves it: the upstream version changed. Register it again from the upstream file, with the same id.";
    }

    if (patch.state === "failed") {
        return patch.failed
            ? `The last write was put back: ${patch.failed}`
            : "The last write did not come out as this patch's result, so the file was put back. Apply again to retry.";
    }

    return SENTENCES[patch.state] ?? "";
}

const MUTED = "color:var(--muted)";
const SMALL = "font-size:.88em";

/** How many rows of a diff the page draws before it says how many it left out. */
const DIFF_ROWS = 60;
const BUTTONS = "display:flex;gap:8px;flex-wrap:wrap;margin-top:10px";

/** One diff row's colours: what the edit takes out, what it puts in, and what it leaves alone. */
const ROWS = {
    "-": "background:var(--err-soft)",
    "+": "background:var(--ok-soft)",
    " ": "",
};

/**
 * The lines of one edit as a diff: the change with three lines around it, and how many lines are left out. Both
 * sides come from the record itself, so the diff is the patch, not the file.
 */
export function diffOf(edit) {
    const before = String(edit.old ?? "").split("\n");
    const after = String(edit.new ?? "").split("\n");
    let head = 0;

    while (head < before.length && head < after.length && before[head] === after[head]) {
        head += 1;
    }

    let tail = 0;

    while (
        tail < before.length - head &&
        tail < after.length - head &&
        before[before.length - 1 - tail] === after[after.length - 1 - tail]
    ) {
        tail += 1;
    }

    const rows = [
        ...before.slice(Math.max(0, head - 3), head).map((text) => ({ mark: " ", text })),
        ...before.slice(head, before.length - tail).map((text) => ({ mark: "-", text })),
        ...after.slice(head, after.length - tail).map((text) => ({ mark: "+", text })),
        ...before.slice(before.length - Math.min(tail, 3)).map((text) => ({ mark: " ", text })),
    ];

    return { rows: rows.slice(0, DIFF_ROWS), left: Math.max(0, rows.length - DIFF_ROWS) };
}

export default function setup(pocket) {
    const { html, useEffect, useState } = pocket;

    /** "4 edits · applied 10m ago by watch", "1 edit · never applied". */
    function summary(patch) {
        const edits = `${patch.count} ${patch.count === 1 ? "edit" : "edits"}`;

        if (!patch.lastAppliedAt) {
            return `${edits} · never applied`;
        }

        const minutes = Math.max(0, Math.round((Date.now() - Date.parse(patch.lastAppliedAt)) / 60_000));
        const when =
            minutes < 1 ? "just now" : minutes < 90 ? `${minutes}m ago` : `${Math.round(minutes / 60)}h ago`;

        return `${edits} · ${when}${patch.lastAppliedBy ? ` by ${patch.lastAppliedBy}` : ""}`;
    }

    const short = (sha) => (typeof sha === "string" ? sha.slice(0, 8) : "—");

    /** Where the file stands: the three shas, and how many ways back are kept. Built as one string, so no space is lost. */
    function shas(patch) {
        const backups = patch.backups === 1 ? "1 backup" : `${patch.backups} backups`;
        const version = patch.appVersion === undefined ? "" : ` · ${patch.appVersion}`;

        return `base ${short(patch.base)} · result ${short(patch.result)} · now ${
            patch.current === undefined ? "gone" : short(patch.current)
        }${version} · ${backups}`;
    }

    /** How often the text an edit looks for is in the file now. */
    function editNote(edit) {
        if (edit.count === 1) {
            return null;
        }

        return edit.count === 0 ? "not found" : `×${edit.count}`;
    }

    function Diff({ edit }) {
        const { rows, left } = diffOf(edit);

        if (rows.length === 0) {
            return null;
        }

        return html`<div
            style="margin:2px 0 0;border:1px solid var(--hair);border-radius:8px;overflow:hidden"
        >
            ${rows.map(
                (row) => html`<div
                    style=${`display:flex;gap:4px;padding:1px 8px;font:11px/1.55 var(--mono);white-space:pre-wrap;overflow-wrap:anywhere;${ROWS[row.mark]}`}
                ><span style="flex:none;opacity:.55">${row.mark}</span><span style="min-width:0">${row.text || " "}</span></div>`,
            )}
            ${
                left > 0 &&
                html`<div style=${`padding:2px 8px;border-top:1px solid var(--hair);${MUTED};${SMALL}`}>
                    … ${left} more ${left === 1 ? "line" : "lines"}
                </div>`
            }
        </div>`;
    }

    function Edits({ patch }) {
        if (patch.edits.length === 0) {
            return null;
        }

        return html`<div style="display:flex;flex-direction:column;gap:8px;margin-top:6px">
            ${patch.edits.map(
                (edit) => html`<div style="display:flex;flex-direction:column;min-width:0">
                    <div style="display:flex;gap:8px;align-items:baseline">
                        <span style=${`${MUTED};${SMALL}`}>L${edit.line ?? "—"}</span>
                        ${
                            editNote(edit) !== null &&
                            html`<span style=${`color:var(--err);${SMALL};white-space:nowrap`}>${editNote(edit)}</span>`
                        }
                    </div>
                    <${Diff} edit=${edit} />
                </div>`,
            )}
        </div>`;
    }

    function Details({ patch }) {
        return html`<div style="display:flex;flex-direction:column;gap:4px;margin-top:8px">
            <code style=${`${MUTED};${SMALL};overflow-wrap:anywhere`}>${patch.file}</code>
            <p style=${`margin:0;${MUTED};${SMALL}`}>${shas(patch)}</p>
            ${
                patch.scope.length > 0 &&
                html`<ul style="margin:4px 0 0;padding-left:18px">
                    ${patch.scope.map((line) => html`<li>${line}</li>`)}
                </ul>`
            }
            <${Edits} patch=${patch} />
            ${
                patch.reversible === false
                    ? html`<p style=${`margin:4px 0 0;color:var(--err);${SMALL}`}>
                          This patch cannot be taken back exactly, so Revert stays off. Register it again from the upstream
                          file.
                      </p>`
                    : patch.reversible === true &&
                      html`<p style=${`margin:4px 0 0;${MUTED};${SMALL}`}>
                          Revert puts the file back exactly as it was: the diff above, run backwards.
                      </p>`
            }
            ${
                patch.state === "applied" &&
                html`<p style=${`margin:4px 0 0;${MUTED};${SMALL}`}>${stateNote(patch)}</p>`
            }
        </div>`;
    }

    function Card({ patch, open, onToggle, onAsk, busy }) {
        const style = STATES[patch.state] ?? STATES.foreign;
        const canApply = patch.state === "ready" || patch.state === "failed";
        const canRevert = patch.state === "applied" && patch.reversible !== false;
        const off = patch.state === "disabled";

        return html`<div
            class="list-item"
            style=${`display:block;padding:calc(10px * var(--space-y)) calc(12px * var(--space-x))`}
        >
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                <strong>${patch.extension}</strong>
                <span class="chip" style=${`color:${style.colour}`}>${style.word}</span>
                <span style=${`${MUTED};${SMALL};margin-left:auto`}>${summary(patch)}</span>
            </div>
            <p style="margin:2px 0 0">${patch.purpose}</p>
            ${
                patch.state !== "applied" &&
                html`<p style=${`margin:6px 0 0;color:var(--warn);${SMALL}`}>${stateNote(patch)}</p>`
            }
            ${open && html`<${Details} patch=${patch} />`}
            <div style=${BUTTONS}>
                ${
                    canApply &&
                    html`<button
                        class="button"
                        disabled=${busy}
                        onClick=${() => onAsk("apply", { id: patch.id })}
                    >
                        Apply
                    </button>`
                }
                ${
                    canRevert &&
                    html`<button
                        class="button"
                        disabled=${busy}
                        onClick=${() => onAsk("revert", { id: patch.id })}
                    >
                        Revert
                    </button>`
                }
                ${
                    patch.state !== "other" &&
                    html`<button
                        class="button ghost"
                        disabled=${busy}
                        onClick=${() => onAsk("toggle", { id: patch.id, off: !off })}
                    >
                        ${off ? "Enable" : "Disable"}
                    </button>`
                }
                <button class="button ghost" onClick=${() => onToggle(patch.id, open)}>
                    ${open ? "Collapse" : "Details"}
                </button>
            </div>
        </div>`;
    }

    /**
     * The patches under their groups: a heading each with its own fold, the heading counting what needs attention.
     * Patches with no group come last, so a group is always something someone asked for.
     */
    function Sections({ patches, busy, toggled, onToggle, onAsk, folded, onFold }) {
        const groups = new Map();

        for (const patch of patches) {
            const key = patch.group ?? "";
            const list = groups.get(key);

            if (list === undefined) {
                groups.set(key, [patch]);
            } else {
                list.push(patch);
            }
        }

        const keys = [...groups.keys()].sort((a, b) =>
            a === "" ? 1 : b === "" ? -1 : a.localeCompare(b, undefined, { numeric: true }),
        );

        return keys.map((key) => {
            const list = groups.get(key);
            const need = list.filter((patch) => ["foreign", "failed", "ready"].includes(patch.state)).length;
            const isFolded = folded[key] === true;

            return html`<section key=${`group:${key}`} style="margin-top:10px">
                <button
                    class="list-item"
                    style="display:flex;align-items:center;gap:8px;width:100%;background:none;text-align:left"
                    aria-expanded=${!isFolded}
                    onClick=${() => onFold(key, isFolded)}
                >
                    <strong style=${key === "" ? MUTED : undefined}>${key === "" ? "No group" : key}</strong>
                    <span style=${`${MUTED};${SMALL}`}
                        >${`${list.length} ${list.length === 1 ? "patch" : "patches"}${need > 0 ? `, ${need} need attention` : ""}`}</span
                    >
                    <span style=${`margin-left:auto;${MUTED};${SMALL}`}>${isFolded ? "Show" : "Hide"}</span>
                </button>
                ${
                    !isFolded &&
                    html`<div class="sheet-list">
                        ${list.map((patch) => {
                            const open = patch.id in toggled ? toggled[patch.id] : patch.state !== "applied";

                            return html`<${Card}
                                key=${patch.id}
                                patch=${patch}
                                open=${open}
                                busy=${busy}
                                onAsk=${onAsk}
                                onToggle=${onToggle}
                            />`;
                        })}
                    </div>`
                }
            </section>`;
        });
    }

    function Patches() {
        const [answer, setAnswer] = useState(null);
        const [failure, setFailure] = useState(null);
        const [busy, setBusy] = useState(false);
        const [toggled, setToggled] = useState({});
        const [folded, setFolded] = useState({});

        const ask = async (path, body) => {
            setBusy(true);

            try {
                setAnswer(await pocket.api(path, body, { method: "POST" }));
                setFailure(null);
            } catch (error) {
                setFailure(error.message);
            } finally {
                setBusy(false);
            }
        };

        useEffect(() => {
            const stop = new AbortController();
            // Keep the newest answer: a slow GET state must not overwrite a change that came after it.
            const take = (data) => setAnswer((older) => (older && data.at < older.at ? older : data));
            const leave = pocket.on("patches", take);

            pocket.api("state", undefined, { signal: stop.signal }).then(
                (data) => {
                    if (!stop.signal.aborted) {
                        take(data);
                    }
                },
                (error) => {
                    if (!stop.signal.aborted) {
                        setFailure(error.message);
                    }
                },
            );

            return () => {
                stop.abort();
                leave();
            };
        }, []);

        if (answer === null) {
            return failure
                ? html`<p class="error-box" role="alert">${failure}</p>`
                : html`<${pocket.Loader} />`;
        }

        const patches = answer.patches ?? [];
        const ready = patches.filter((patch) => patch.state === "ready").length;
        const needsWork = patches.filter((patch) =>
            ["foreign", "failed", "ready"].includes(patch.state),
        ).length;

        return html`<div>
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:12px">
                <strong>Patches</strong>
                <span style=${`${MUTED};${SMALL}`}>
                    ${`${patches.length} ${patches.length === 1 ? "patch" : "patches"}${needsWork > 0 ? `, ${needsWork} need attention` : ""}`}
                </span>
                <div style="display:flex;gap:8px;margin-left:auto">
                    <button class="button ghost" disabled=${busy} onClick=${() => ask("rescan", {})}>
                        Rescan
                    </button>
                    <button
                        class="button primary"
                        disabled=${busy || ready === 0}
                        onClick=${() => ask("apply", {})}
                    >
                        Apply all
                    </button>
                </div>
            </div>
            ${
                (answer.error || failure) &&
                html`<p class="error-box small" role="alert">${answer.error ?? failure}</p>`
            }
            ${
                patches.length === 0
                    ? html`<p style=${MUTED}>No patches yet. Register one with the <code>auto_patch</code> tool.</p>`
                    : html`<${Sections}
                          patches=${patches}
                          busy=${busy}
                          toggled=${toggled}
                          folded=${folded}
                          onAsk=${ask}
                          onFold=${(key, isFolded) => setFolded({ ...folded, [key]: !isFolded })}
                          onToggle=${(id, isOpen) => setToggled({ ...toggled, [id]: !isOpen })}
                      />`
            }
            <p style=${`margin-top:12px;${MUTED};${SMALL};overflow-wrap:anywhere`}>Watching ${answer.from}</p>
        </div>`;
    }

    pocket.page({ id: "patches", title: "Patches", component: Patches });
    pocket.rail({ id: "patches", title: "Patches", iconPath: PLASTER, page: "patches" });
}
