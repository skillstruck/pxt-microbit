/// <reference path="../node_modules/pxt-core/localtypings/pxtarget.d.ts" />
/// <reference path="../node_modules/pxt-core/built/pxtcompiler.d.ts" />
/// <reference path="../node_modules/pxt-core/built/pxtlib.d.ts" />
/// <reference path="../node_modules/pxt-core/localtypings/pxteditor.d.ts" />
/// <reference path="dapjs.d.ts" />
import * as dialogs from "./dialogs";
import * as flash from "./flash";
import * as patch from "./patch";

pxt.editor.initExtensionsAsync = function (opts: pxt.editor.ExtensionOptions): Promise<pxt.editor.ExtensionResult> {
    pxt.debug('loading microbit target extensions...')

    const manyAny = Math as any;
    if (!manyAny.imul)
        manyAny.imul = function (a: number, b: number): number {
            const ah = (a >>> 16) & 0xffff;
            const al = a & 0xffff;
            const bh = (b >>> 16) & 0xffff;
            const bl = b & 0xffff;
            // the shift by 0 fixes the sign on the high part
            // the final |0 converts the unsigned value into a signed value
            return ((al * bl) + (((ah * bl + al * bh) << 16) >>> 0) | 0);
        };

    const res: pxt.editor.ExtensionResult = {
        hexFileImporters: []
    };

    pxt.usb.setFilters([{
        vendorId: 0x0D28,
        productId: 0x0204,
        classCode: 0xff,
        subclassCode: 0x03 // the ctrl pipe endpoint
    }, {
        vendorId: 0x0D28,
        productId: 0x0204,
        classCode: 0xff,
        subclassCode: 0x00 // the custom CMSIS2 endpoint
    }])

    res.mkPacketIOWrapper = flash.mkDAPLinkPacketIOWrapper;
    res.blocklyPatch = patch.patchBlocks;
    res.showProgramTooLargeErrorAsync = dialogs.showProgramTooLargeErrorAsync;

    setupTutorialFullToolbox(opts.projectView);
    setupGhSearchFallback();
    setupGitHubRepoFallback();
    setupGitHubSearchFallback();
    setupGitHubLatestVersionFallback();
    setupGitHubLoadPackageFallback();
    setupGitHubIconFallback();
    setupGitHubDownloadPackageGuard();
    setupCustomConflictDetection();
    setupPythonPasteIndentFix(opts.projectView);
    setupMonacoToolboxToggle(opts.projectView);
    // Fire-and-forget; we don't want to block extension init on cache cleanup.
    purgePoisonedScriptCacheAsync().catch(e => pxt.debug("purgePoisonedScriptCacheAsync failed: " + e));
    purgePoisonedHexCacheAsync().catch(e => pxt.debug("purgePoisonedHexCacheAsync failed: " + e));

    return Promise.resolve<pxt.editor.ExtensionResult>(res);
}

// Skill Struck: tutorial mode normally sets editorState.filters.blocks from
// the tutorial's usedBlocks set, hiding any toolbox category whose blocks
// aren't referenced in the tutorial markdown — including extensions a student
// just installed. We poll for that filter while a tutorial is active and clear
// it, then force the blocks editor to refresh its toolbox so the new deps
// (e.g. NeoPixel + Sonar) all appear. Step progression and the rest of the
// tutorial UI are unaffected.
function setupTutorialFullToolbox(projectView: pxt.editor.IProjectView) {
    if (!projectView) return;
    const pv = projectView as any;
    if (pv._ssTutorialFullToolboxInterval) return;
    pv._ssTutorialFullToolboxInterval = setInterval(() => {
        try {
            if (typeof pv.isTutorial !== "function" || !pv.isTutorial()) return;
            // Cheap stale-state check so we don't fire setState every tick when
            // there's nothing to clear; the actual update uses the functional
            // form below so it applies against the latest committed state.
            const staleEditorState = pv.state && pv.state.editorState;
            if (!staleEditorState) return;
            const staleFilters = staleEditorState.filters;
            if (!staleFilters || (!staleFilters.blocks && !staleFilters.namespaces)) return;
            pv.setState((prev: any) => {
                const editorState = prev && prev.editorState;
                if (!editorState || !editorState.filters) return null;
                const next = Object.assign({}, editorState);
                delete next.filters;
                return { editorState: next };
            }, () => {
                try {
                    const ed = pv.editor;
                    if (ed && typeof ed.refreshToolbox === "function") {
                        ed.refreshToolbox();
                    } else if (typeof pv.forceUpdate === "function") {
                        pv.forceUpdate();
                    }
                } catch (e) {
                    pxt.debug("refreshToolbox after clear failed: " + e);
                }
            });
        } catch (e) {
            pxt.debug("clearTutorialFilters failed: " + e);
        }
    }, 250);
}

// Skill Struck: the static-pack editor calls `${apiRoot}ghsearch/<target>/<platform>?q=<query>`
// to populate the Extensions panel home view (preferred slugs joined by `|`) and the user-typed
// search results. In production `apiRoot` resolves to `/api/` (pxt.Cloud.apiRoot falls back to
// `/api/` when not on localhost), so the request hits the hosted edge router. That router
// implements `/api/gh/<owner>/<repo>/...` for individual package metadata but NOT
// `/api/ghsearch/`, so the SPA catch-all returns the editor's index.html with HTTP 200. The
// JSON parse fails, the extensions code treats it as empty, and every external approvedRepoLib
// repo (neopixel, sonar, oled, maqueen, cutebot, microturtle, ...) silently vanishes from the
// panel while bundled libs still render.
//
// Patch httpGetJsonAsync to intercept ghsearch URLs: if the real response doesn't come back as
// a usable items array, synthesize one from the already-loaded approvedRepoLib so the panel
// can render tiles. Individual repo metadata still comes through the real /api/gh/ proxy.
function setupGhSearchFallback() {
    const U: any = (pxt as any).U || (pxt as any).Util;
    if (!U || typeof U.httpGetJsonAsync !== "function") return;
    if (U._ssGhSearchPatched) return;
    U._ssGhSearchPatched = true;
    const orig = U.httpGetJsonAsync;
    U.httpGetJsonAsync = function (url: string): Promise<any> {
        if (typeof url !== "string" || !/\/api\/ghsearch\//.test(url)) {
            return orig.call(U, url);
        }
        return orig.call(U, url).then(
            (resp: any) => {
                if (resp && Array.isArray(resp.items)) return resp;
                return synthesizeGhSearchResponse(url);
            },
            () => synthesizeGhSearchResponse(url)
        );
    };
}

function synthesizeGhSearchResponse(url: string): Promise<{ items: any[] }> {
    const m = url.match(/[?&]q=([^&]+)/);
    if (!m) return Promise.resolve({ items: [] });
    let query = "";
    try {
        query = decodeURIComponent(m[1]);
    } catch (e) {
        query = m[1];
    }
    const terms = query.split("|").map(s => s.trim()).filter(Boolean);
    if (!terms.length) return Promise.resolve({ items: [] });
    return (pxt as any).targetConfigAsync().then(
        (cfg: any) => {
            const lib = cfg && cfg.packages && cfg.packages.approvedRepoLib;
            if (!lib) return { items: [] };
            const entries = Object.keys(lib).map(k => ({ slug: k, meta: lib[k] || {} }));
            const matched: { [slug: string]: { slug: string; meta: any } } = {};
            for (const term of terms) {
                const needle = term.toLowerCase();
                const exact = entries.filter(e => e.slug.toLowerCase() === needle)[0];
                if (exact) {
                    matched[exact.slug] = exact;
                    continue;
                }
                for (const e of entries) {
                    const repoPart = (e.slug.split("/")[1] || e.slug).toLowerCase();
                    if (repoPart.indexOf(needle) >= 0) matched[e.slug] = e;
                }
            }
            const items = Object.keys(matched).map(slug => ({
                full_name: slug,
                name: slug.split("/")[1] || slug,
                description: "",
                default_branch: "master",
                private: false,
                fork: false,
                updated_at: new Date(0).toISOString(),
                stargazers_count: 0
            }));
            return { items };
        },
        () => ({ items: [] as any[] })
    );
}

// Skill Struck: pxt.github.searchAsync fast-paths a slug-list query (which is
// what the Extensions home view sends — every preferred slug joined by `|`)
// through pxt.github.repoAsync per slug, NEVER hitting the ghsearch endpoint
// the previous setupGhSearchFallback() handles. repoAsync delegates to a proxy
// at `${apiRoot}gh/<owner>/<repo>`; when that proxy can't answer for a slug
// (404, SPA fallback, missing org, etc.) the helper resolves to undefined and
// the tile silently disappears — that's the home-view symptom on the hosted
// editor even though approvedRepoLib has every kit package.
//
// Patch repoAsync to keep the proxy path as the primary source (so real
// metadata still flows through when available) and only synthesize a minimal
// repo object from approvedRepoLib when the proxy returns nothing.
function setupGitHubRepoFallback() {
    const github: any = (pxt as any).github;
    if (!github || typeof github.repoAsync !== "function") return;
    if (github._ssRepoFallbackPatched) return;
    github._ssRepoFallbackPatched = true;
    const orig = github.repoAsync;
    github.repoAsync = async function (repopath: string, config: any) {
        let result: any;
        try {
            result = await orig.call(github, repopath, config);
        } catch (e) {
            pxt.debug("repoAsync proxy failed for " + repopath + ", falling back: " + e);
            result = undefined;
        }
        if (result) return result;
        return synthesizeRepoFromApprovedLib(repopath, config);
    };
}

function synthesizeRepoFromApprovedLib(repopath: string, config: any): any {
    if (!repopath || !config) return undefined;
    const lib = config.approvedRepoLib;
    if (!lib) return undefined;
    const cleaned = String(repopath).split("#")[0].split("?")[0];
    const parts = cleaned.split("/").filter(Boolean);
    if (parts.length < 2) return undefined;
    const owner = parts[0];
    const name = parts[1];
    const fullName = owner + "/" + name;
    const needle = fullName.toLowerCase();
    const matched = Object.keys(lib).filter(k => k.toLowerCase() === needle)[0];
    if (!matched) return undefined;
    return {
        github: true,
        owner: owner.toLowerCase(),
        fullName: matched,
        fileName: undefined,
        slug: matched.toLowerCase(),
        name: name,
        description: "",
        defaultBranch: "master",
        tag: undefined,
        status: pxt.github.GitRepoStatus.Approved
    };
}

// Skill Struck: setupGitHubRepoFallback patches the namespace-level
// pxt.github.repoAsync, but pxt.github.searchAsync's body references repoAsync
// via *closure binding* to the local function declaration — not via
// pxt.github.repoAsync. So when the data provider calls
// pxt.github.searchAsync('slug1|slug2|...', packages) for the Extensions panel
// home view, the per-slug repoAsync calls go through the unpatched closure
// reference, return undefined for whatever the hosted proxy can't answer for,
// and the final filter drops them. Result: searchAsync returns 0 items even
// though approvedRepoLib has every preferred slug and the namespace-level
// repoAsync patch correctly returns synthesized objects when called directly.
//
// Wrap pxt.github.searchAsync itself (which the data provider DOES access by
// property lookup) and patch up missing entries from approvedRepoLib after
// the original runs. Slug-list queries (home view) get exact-match synthesis;
// free-text queries (search bar like "neo") get substring-match synthesis
// against repo names. When the original returns valid items (e.g., on local
// dev hitting makecode.com), they pass through unchanged.
function setupGitHubSearchFallback() {
    const github: any = (pxt as any).github;
    if (!github || typeof github.searchAsync !== "function") return;
    if (github._ssSearchFallbackPatched) return;
    github._ssSearchFallbackPatched = true;
    const orig = github.searchAsync;
    github.searchAsync = async function (query: string, config: any) {
        let result: any[] = [];
        let originalError: any = null;
        try {
            const r = await orig.call(github, query, config);
            if (Array.isArray(r)) result = r;
        } catch (e) {
            pxt.debug("searchAsync original failed, attempting fallback: " + e);
            originalError = e;
        }
        // No fallback data available — preserve the original promise outcome
        // so the data provider's .catch(handleNetworkError) still fires.
        if (!query || !config || !config.approvedRepoLib) {
            if (originalError) throw originalError;
            return result;
        }

        const lib = config.approvedRepoLib;
        const libSlugs = Object.keys(lib);
        const terms = String(query).split("|").map(s => s.trim()).filter(Boolean);

        // Index whatever the original returned so we can prefer its richer
        // metadata over a synthesized stub when both are available for the
        // same slug.
        const bySlug: { [k: string]: any } = {};
        for (const r of result) {
            if (r && r.fullName) bySlug[String(r.fullName).toLowerCase()] = r;
        }

        // Build the final array in query/terms order rather than mutating the
        // original in place — keeps curated-tile sequence intact for partial
        // upstream hits.
        const ordered: any[] = [];
        const seen: { [k: string]: boolean } = {};
        const emit = (repo: any) => {
            if (!repo || !repo.fullName) return;
            const key = String(repo.fullName).toLowerCase();
            if (seen[key]) return;
            ordered.push(repo);
            seen[key] = true;
        };

        for (const term of terms) {
            const synth = synthesizeRepoFromApprovedLib(term, config);
            if (synth) {
                const key = String(synth.fullName).toLowerCase();
                emit(bySlug[key] || synth);
                continue;
            }
            // Free-text term — substring-match against the repo half of each
            // approved slug, emitting matches for this term before moving on.
            const needle = term.toLowerCase();
            for (const slug of libSlugs) {
                const key = slug.toLowerCase();
                if (seen[key]) continue;
                const repoPart = (slug.split("/")[1] || slug).toLowerCase();
                if (repoPart.indexOf(needle) >= 0) {
                    emit(bySlug[key] || synthesizeRepoFromApprovedLib(slug, config));
                }
            }
        }
        // Defensive: surface any original results not requested via terms so
        // we never strictly subtract from the upstream response.
        for (const r of result) emit(r);

        if (!ordered.length && originalError) throw originalError;
        return ordered;
    };
}

// Skill Struck: install of an external extension calls
// pxt.github.db.loadPackageAsync, which first tries the hosted proxy via
// proxyWithCdnLoadPackageAsync (`/api/gh/<owner>/<repo>/<tag>/text`). When
// the proxy returns nothing for a slug it does NOT throw — it resolves with
// `{ files: undefined }`, the outer loadPackageAsync's catch never fires,
// the malformed value gets cached, and downstream `Object.keys(undefined)`
// in MakeCode's setFiles crashes the install with:
//
//   TypeError: Cannot convert undefined or null to object
//     at Object.keys → n.mapMap → h.setFiles → MainPackage.loadAsync
//
// Skill Struck: pxt.github.latestVersionAsync resolves an unpinned
// `github:owner/repo` URL into a specific tag by calling listRefsExtAsync
// against the proxy. On hosted, that endpoint returns empty/404 for the
// repos the proxy can't serve (e.g., microsoft/*), so latestVersionAsync
// resolves to undefined. Callers then template-stringify into
// `repoWithTag = "owner/repo#" + undefined`, producing "owner/repo#undefined"
// which propagates downstream — and was the @undefined we saw in the
// jsDelivr URL during testing.
//
// Wrap latestVersionAsync to give a usable answer when the underlying ref
// listing can't: prefer the original's result, otherwise consult
// config.releases.v<major> for a per-repo pin, otherwise fall back to
// "master". Same defensive pattern as the other wraps — pass-through when
// real data is available, synthesize when it isn't.
function setupGitHubLatestVersionFallback() {
    const github: any = (pxt as any).github;
    if (!github || typeof github.latestVersionAsync !== "function") return;
    if (github._ssLatestVersionPatched) return;
    github._ssLatestVersionPatched = true;
    const orig = github.latestVersionAsync;
    github.latestVersionAsync = async function (repopath: string, config: any, useProxy?: boolean, noCache?: boolean) {
        let result: any;
        try {
            result = await orig.call(github, repopath, config, useProxy, noCache);
        } catch (e) {
            pxt.debug("latestVersionAsync original failed for " + repopath + ": " + e);
        }
        if (result && typeof result === "string" && result !== "undefined" && result !== "null") {
            return result;
        }
        const parsed = github.parseRepoId(repopath);
        if (parsed && config) {
            const targetVer = (pxt as any).appTarget && (pxt as any).appTarget.versions && (pxt as any).appTarget.versions.target;
            const major = typeof targetVer === "string" ? targetVer.split(".")[0] : "";
            const releaseList = major && config.releases && config.releases["v" + major];
            if (Array.isArray(releaseList)) {
                for (const releaseStr of releaseList) {
                    const release = github.parseRepoId(releaseStr);
                    if (release && release.fullName && parsed.fullName
                        && release.fullName.toLowerCase() === parsed.fullName.toLowerCase()
                        && release.tag) {
                        pxt.debug(`latestVersionAsync fallback: pinned ${parsed.fullName} to ${release.tag} (releases.v${major})`);
                        return release.tag;
                    }
                }
            }
        }
        pxt.debug(`latestVersionAsync fallback: no tag found for ${repopath}, defaulting to master`);
        return "master";
    };
}

// Wrap proxyWithCdnLoadPackageAsync: if the proxy returns something
// missing or empty, fall back to fetching files directly from jsDelivr's
// GitHub CDN (cdn.jsdelivr.net/gh/<owner>/<repo>@<tag>/<file>), which
// proxies raw.githubusercontent.com without rate limits and is allowed
// under most CSP/COEP configurations. The proxy's real response still
// wins when it works, so working repos stay untouched.
function setupGitHubLoadPackageFallback() {
    const github: any = (pxt as any).github;
    if (!github) return;
    // pxt.github.db is initialized lazily by the workspace; if it's not on the
    // namespace yet at initExtensionsAsync time we'd silently no-op and the
    // wrap would never install. Retry on a short interval until db.proxyWithCdnLoadPackageAsync
    // exists, then install the wrap exactly once.
    if (github._ssLoadPkgRetrying) return;
    github._ssLoadPkgRetrying = true;
    let attempts = 0;
    const tryInstall = () => {
        if (github.db && typeof github.db.proxyWithCdnLoadPackageAsync === "function" && !github.db._ssLoadPkgPatched) {
            installLoadPackageWrap(github.db);
            github._ssLoadPkgRetrying = false;
            return;
        }
        if (++attempts > 200) { // ~50s @ 250ms
            pxt.debug("setupGitHubLoadPackageFallback: gave up waiting for github.db");
            github._ssLoadPkgRetrying = false;
            return;
        }
        setTimeout(tryInstall, 250);
    };
    tryInstall();
}

function installLoadPackageWrap(db: any) {
    db._ssLoadPkgPatched = true;
    const orig = db.proxyWithCdnLoadPackageAsync.bind(db);
    db.proxyWithCdnLoadPackageAsync = async function (repopath: string, tag: string) {
        let result: any;
        try {
            result = await orig(repopath, tag);
        } catch (e) {
            pxt.debug("proxyWithCdnLoadPackageAsync failed for " + repopath + "@" + tag + ", falling back: " + e);
            result = undefined;
        }
        if (result && result.files && typeof result.files === "object" && Object.keys(result.files).length > 0) {
            return result;
        }
        pxt.debug("proxy returned empty package for " + repopath + "@" + tag + ", fetching from jsDelivr");
        return fetchPackageFromJsDelivr(repopath, tag);
    };
}

// Skill Struck: Extensions panel tiles compute <img src=…> via
// pxt.github.repoIconUrl(repo), which by default routes through
// `${cdnApiUrl}/gh/<owner>/<repo>/icon`. The hosted proxy doesn't serve that
// endpoint for the repos it can't proxy, so every external tile renders with
// Chrome's broken-image placeholder.
//
// First attempt patched pxt.github.mkRepoIconUrl, but pxt-core's repoIconUrl
// references mkRepoIconUrl via closure binding (the local function declared
// in the same scope) — same pattern that bit searchAsync vs repoAsync.
// Namespace property override doesn't intercept closure-bound calls. Wrap
// pxt.github.repoIconUrl itself (which IS what callers like the Extensions
// panel access via property lookup) and synthesize a jsDelivr URL directly.
// Image src is synchronous so there's no clean "try proxy first, fall back"
// pattern — we just always go to jsDelivr, which serves any public GitHub
// file with no rate limits.
function setupGitHubIconFallback() {
    const github: any = (pxt as any).github;
    if (!github || typeof github.repoIconUrl !== "function") return;
    if (github._ssIconPatched) return;
    github._ssIconPatched = true;
    // Also override mkRepoIconUrl on the namespace for any consumer that
    // somehow accesses it via property lookup; harmless if nothing does.
    github.mkRepoIconUrl = buildJsDelivrIconUrl;
    github.repoIconUrl = function (repo: any) {
        if (!repo || !repo.fullName) return undefined;
        // Approval check is still enforced — same as the original.
        const ApprovedStatus = github.GitRepoStatus && github.GitRepoStatus.Approved;
        if (ApprovedStatus != null && repo.status !== ApprovedStatus) return undefined;
        return buildJsDelivrIconUrl(repo);
    };
}

function buildJsDelivrIconUrl(repo: any): string | undefined {
    if (!repo || !repo.fullName) return undefined;
    const ref = repo.tag || repo.defaultBranch || "master";
    return `https://cdn.jsdelivr.net/gh/${repo.fullName}@${ref}/icon.png`;
}

async function fetchPackageFromJsDelivr(repopath: string, tag: string): Promise<{ files: { [k: string]: string } }> {
    const ref = tag || "master";
    const slug = String(repopath);
    const base = `https://cdn.jsdelivr.net/gh/${slug}@${ref}`;
    const configName = (pxt as any).CONFIG_NAME || "pxt.json";

    // 1. Fetch pxt.json to learn which files this package ships.
    const configResp = await fetch(`${base}/${configName}`);
    if (!configResp.ok) {
        throw new Error(`jsDelivr ${configName} fetch failed for ${slug}@${ref}: HTTP ${configResp.status}`);
    }
    const configText = await configResp.text();
    let parsed: any;
    try {
        parsed = JSON.parse(configText);
    } catch (e) {
        throw new Error(`jsDelivr ${configName} parse failed for ${slug}@${ref}: ${e}`);
    }

    // 2. Fetch each declared file (and testFiles, since MakeCode reads both).
    const declared: string[] = [];
    if (Array.isArray(parsed.files)) declared.push(...parsed.files);
    if (Array.isArray(parsed.testFiles)) declared.push(...parsed.testFiles);

    const files: { [k: string]: string } = { [configName]: configText };
    const missing: string[] = [];
    await Promise.all(declared.map(async (name) => {
        if (files[name]) return; // already have it (configName, dedupe)
        try {
            const r = await fetch(`${base}/${encodeURI(name)}`);
            if (r.ok) files[name] = await r.text();
            else {
                pxt.debug(`jsDelivr file ${name} HTTP ${r.status} for ${slug}@${ref}`);
                missing.push(`${name} (HTTP ${r.status})`);
            }
        } catch (e) {
            pxt.debug(`jsDelivr file ${name} fetch failed for ${slug}@${ref}: ${e}`);
            missing.push(`${name} (${e})`);
        }
    }));
    // Fail closed on partial fetches so getPublishedScriptAsync's catch path
    // skips caching this truncated result. Returning a partial map here would
    // poison the IndexedDB script cache and re-create the bug this PR fixes.
    if (missing.length) {
        throw new Error(`jsDelivr partial fetch for ${slug}@${ref}: missing ${missing.join(", ")}`);
    }
    return { files };
}

// Skill Struck: pxt.github.downloadPackageAsync's return value flows into
// getPublishedScriptAsync, which caches `result.files` into IndexedDB
// (SCRIPT_TABLE) under the upgraded package id. When earlier install
// attempts hit the broken hosted proxy *before* our fallback shipped,
// the result was `{ files: undefined }` — and the workspace happily wrote
// `files: undefined` to IndexedDB. Subsequent install clicks then hit the
// cache, return undefined files, and crash in setFiles -> Object.keys.
//
// Wrap downloadPackageAsync to throw when the underlying loadPackageAsync
// resolves with an empty/missing files map. A throw skips the cache write
// in getPublishedScriptAsync's catch block, so future failed downloads
// stop poisoning the cache. Combined with the IndexedDB purge below,
// this prevents the bug from recurring and recovers users already stuck
// from previous failed attempts.
function setupGitHubDownloadPackageGuard() {
    const github: any = (pxt as any).github;
    if (!github || typeof github.downloadPackageAsync !== "function") return;
    if (github._ssDownloadGuardPatched) return;
    github._ssDownloadGuardPatched = true;
    const orig = github.downloadPackageAsync;
    github.downloadPackageAsync = async function (repoWithTag: string, config: any) {
        const result = await orig.call(github, repoWithTag, config);
        if (result && result.files && typeof result.files === "object" && Object.keys(result.files).length > 0) {
            return result;
        }
        // Empty result. Try jsDelivr directly so we still install successfully.
        pxt.debug("downloadPackageAsync empty for " + repoWithTag + ", refetching via jsDelivr");
        const p: any = github.parseRepoId(repoWithTag);
        if (!p) throw new Error("ss-guard: cannot parse repo id " + repoWithTag);
        // parseRepoId can return the literal strings "undefined"/"null" as the
        // tag when an upstream template-stringified an undefined into the URL
        // (e.g. `${repo.fullName}#${tag}` with tag === undefined). Treat those
        // as no-tag and resolve via our latestVersionAsync wrap (which honors
        // releases.v<major>) or fall back to master.
        const rawTag = p.tag && p.tag !== "undefined" && p.tag !== "null" ? p.tag : undefined;
        let tag: any = rawTag;
        if (!tag && github.latestVersionAsync) {
            try { tag = await github.latestVersionAsync(p.slug, config); } catch { }
        }
        if ((!tag || tag === "undefined" || tag === "null") && github.db && github.db.latestVersionAsync) {
            try { tag = await github.db.latestVersionAsync(p.slug, config); } catch { }
        }
        if (!tag || tag === "undefined" || tag === "null") tag = "master";
        return fetchPackageFromJsDelivr(p.fullName, tag);
    };
}

// Skill Struck: pxt.Package.prototype.findConflictsAsync only catches three
// classes of conflict (core duplicates, yotta config overlap, same-name
// version mismatch). It does NOT detect symbol-level overlap — two packages
// that declare overlapping namespaces, duplicate filenames, or functions
// with the same name compile-error with "function already defined" but pass
// through findConflictsAsync because their package names differ and they
// have no yotta-config collisions.
//
// elecfreaks/pxt-cutebot (name "cutebot") and elecfreaks/pxt-cutebot-pro
// (name "pxt-cutebotpro") both ship IR.cpp / shims.d.ts / enums.d.ts and
// share namespace declarations, so installing both produces a broken
// project. Local makecode.com upstream has the same limitation — this
// isn't a hosted-vs-local divergence, it's a pxt-core gap that affects
// every kit fork built atop the same base.
//
// Wrap findConflictsAsync to inject synthetic PkgConflictError entries when
// a package about to be installed is in the same mutual-exclusion group
// as an already-installed extension. The popup logic in
// addDependencyAsync's call site uses `conflict.pkg0.id` for the
// "Remove {pkg0.id} and add {newPkg.name}" dialog text and to drive the
// subsequent removeDepAsync call, so the synthetic conflicts integrate
// transparently with the existing UI.
function setupCustomConflictDetection() {
    const Package: any = (pxt as any).Package;
    if (!Package || !Package.prototype || typeof Package.prototype.findConflictsAsync !== "function") return;
    if (Package.prototype._ssCustomConflictPatched) return;
    Package.prototype._ssCustomConflictPatched = true;

    // Each inner array is a group of package names that are mutually
    // exclusive — installing any one of them precludes installing any
    // other. Names match the `name` field of each package's pxt.json
    // (case-insensitive). Add more groups here as new pairs surface.
    const MUTUALLY_EXCLUSIVE_GROUPS: string[][] = [
        ["cutebot", "pxt-cutebotpro"],
        // microsoft/pxt-sonar and DFRobot/pxt-maqueen both declare a top-level
        // `enum PingUnit` (TS2300 Duplicate identifier 'Centimeters'), and
        // maqueen ships its own ultrasonic block. Lesson projects reference the
        // sonar package under the id "sonar"; its pxt.json name is "pxt-sonar".
        ["maqueen", "sonar", "pxt-sonar"],
    ];

    const findGroup = (pkgName: string): string[] | undefined => {
        const needle = String(pkgName).toLowerCase();
        for (const group of MUTUALLY_EXCLUSIVE_GROUPS) {
            if (group.some(g => g.toLowerCase() === needle)) return group;
        }
        return undefined;
    };

    const orig = Package.prototype.findConflictsAsync;
    Package.prototype.findConflictsAsync = async function (pkgOrId: any, version: any) {
        const conflicts: any[] = await orig.call(this, pkgOrId, version) || [];
        try {
            const newPkgName: string | undefined = typeof pkgOrId === "string"
                ? pkgOrId
                : (pkgOrId && pkgOrId.name);
            if (!newPkgName) return conflicts;
            const group = findGroup(newPkgName);
            if (!group) return conflicts;
            const installedDeps = this.parent && typeof this.parent.sortedDeps === "function"
                ? this.parent.sortedDeps() : [];
            const PkgConflictErrorCtor = ((pxt as any).cpp && (pxt as any).cpp.PkgConflictError) || Error;
            for (const depPkg of installedDeps) {
                if (!depPkg || !depPkg.id) continue;
                if (String(depPkg.id).toLowerCase() === String(newPkgName).toLowerCase()) continue;
                if (!group.some(g => g.toLowerCase() === String(depPkg.id).toLowerCase())) continue;
                // Don't double-report if the original already detected this same pkg.
                if (conflicts.some(c => c && c.pkg0 && c.pkg0.id
                    && String(c.pkg0.id).toLowerCase() === String(depPkg.id).toLowerCase())) continue;
                const conflict: any = new PkgConflictErrorCtor(
                    `Extension ${depPkg.id} is mutually exclusive with ${newPkgName}`
                );
                conflict.pkg0 = depPkg;
                conflicts.push(conflict);
            }
        } catch (e) {
            pxt.debug("custom conflict check failed: " + e);
        }
        return conflicts;
    };
}

// Skill Struck (sc-30921): pasting an indented block inside a forever body —
// e.g. a `basic.show_leds("""..."""` flipbook image — shifted the string lines
// right, compounding on repeat. Monaco has two paste-reindent paths and pxt's
// defaults (autoIndent "full", formatOnPaste true) always hit one: the Python
// range formatter (via formatOnPaste) or the `autoIndentOnPaste` contribution
// (active only when autoIndent === Full(4) && !formatOnPaste). Neither treats
// `"""` string content as verbatim. Fix: for Python only, set formatOnPaste
// false AND autoIndent "advanced"(3) — 3 is below the Full(4) paste-reindent
// threshold but still >= 3, so the indent-after-`:` onEnterRules keep working
// (Full vs Advanced is otherwise a no-op for Python; it has no indentationRules).
// Other languages keep pxt's defaults.
//
// Reaching the editor: onDidCreateEditor subscribes too late (monaco loads as
// the editor is created) and this build has no getEditors(). The reliable handle
// is pxt's projectView.textEditor.editor (the raw monaco editor), which we poll
// (idempotent via _ssPasteHooked) like setupTutorialFullToolbox above. enforce()
// re-applies on every config change (loop-safe: reads getOption, writes only on
// mismatch), which also undoes any later clobbering back to Full.
//
// getOption() takes a numeric EditorOption ordinal, which is not stable across
// monaco versions — so we resolve it from the named monaco.editor.EditorOption.*
// constant at runtime, falling back to this build's known values only if the
// enum isn't exposed. (autoIndent = 9, formatOnPaste = 44 in pxt-core 11.4.4.)
const EOPT_AUTO_INDENT_FALLBACK = 9;
const EOPT_FORMAT_ON_PASTE_FALLBACK = 44;

// Skill Struck (sc-42832): Word (and many web pages) turn spaces into
// non-breaking or other Unicode spaces that look identical. pxt's image-literal
// parser (pxtcompiler/emitter/emitter.ts) accepts only " ", "\t" and "\r"
// between pixels, so a pasted `basic.show_leds("""...""")` / `basic.showLeds`
// block fails with error 9206 ("Only 0 . _ (off) and 1 # * (on) are allowed in
// image literals") even though it looks right. After a Python or JavaScript
// paste we replace these characters with a plain space, one for one, inside the
// pasted range only. Quotes and dashes are left alone.
const UNICODE_SPACE_PATTERN = "[\\u00a0\\u1680\\u2000-\\u200a\\u202f\\u205f\\u3000]";
const SPACE_NORMALIZED_LANGUAGES = ["python", "typescript", "javascript"];

function setupPythonPasteIndentFix(projectView: pxt.editor.IProjectView) {
    const win = window as any;
    if (win._ssPastePatchInstalled) return;
    win._ssPastePatchInstalled = true;

    // Resolve an EditorOption ordinal from its named constant, once monaco is up.
    const optIndex = (name: string, fallback: number): number => {
        try {
            const eo = win.monaco && win.monaco.editor && win.monaco.editor.EditorOption;
            const v = eo && eo[name];
            if (typeof v === "number") return v;
        } catch (e) { /* fall through */ }
        return fallback;
    };

    const languageOf = (ed: any): string => {
        try {
            const model = ed && typeof ed.getModel === "function" ? ed.getModel() : null;
            if (!model) return "";
            // This monaco build exposes getModeId, not getLanguageId, on models.
            if (typeof model.getLanguageId === "function") return model.getLanguageId();
            if (typeof model.getModeId === "function") return model.getModeId();
        } catch (e) {
            pxt.debug("paste-fix languageOf failed: " + e);
        }
        return "";
    };
    const isMonacoEditor = (ed: any): boolean =>
        !!ed && typeof ed.updateOptions === "function" && typeof ed.getOption === "function"
        && typeof ed.getModel === "function" && typeof ed.onDidChangeConfiguration === "function";
    // autoIndent must be written to updateOptions as its string name, but
    // getOption returns the numeric ordinal — map back for the restore path.
    const AUTO_INDENT_NAMES = ["none", "keep", "brackets", "advanced", "full"];
    const enforce = (ed: any) => {
        try {
            const isPy = languageOf(ed) === "python";
            const aiIdx = optIndex("autoIndent", EOPT_AUTO_INDENT_FALLBACK);
            const fopIdx = optIndex("formatOnPaste", EOPT_FORMAT_ON_PASTE_FALLBACK);
            let curAI: any, curFOP: any;
            try { curAI = ed.getOption(aiIdx); curFOP = ed.getOption(fopIdx); } catch (e) { return; /* older api */ }
            if (isPy) {
                // Force advanced/false; re-apply if drifted (defeats clobbering).
                if (curAI !== 3 || curFOP !== false) {
                    ed.updateOptions({ autoIndent: "advanced", formatOnPaste: false });
                }
                ed._ssForcedPy = true;
            } else if (ed._ssForcedPy) {
                // Leaving Python: restore the pre-force baseline exactly once, so
                // we don't strand the editor on our Python settings.
                ed._ssForcedPy = false;
                const baseAI = ed._ssBaseAI, baseFOP = ed._ssBaseFOP;
                if (baseAI != null && baseFOP != null && (curAI !== baseAI || curFOP !== baseFOP)) {
                    ed.updateOptions({ autoIndent: AUTO_INDENT_NAMES[baseAI] || "full", formatOnPaste: baseFOP });
                }
            } else {
                // Non-Python editor we never forced: leave its options untouched,
                // but keep the baseline current so any later target/user change is
                // preserved (not reverted) and honored if it later becomes Python.
                ed._ssBaseAI = curAI;
                ed._ssBaseFOP = curFOP;
            }
        } catch (e) {
            pxt.debug("paste-fix enforce failed: " + e);
        }
    };
    // Disabling the paste-reindenters (above) makes paste verbatim, which is
    // right when the block is pasted at its original indent but wrong across a
    // deeper level: the copy dropped the first line's leading whitespace, so the
    // statement lands at the cursor indent while the `"""` string rows paste at
    // their old indent — leaving e.g. `basic.show_leds` at 8 and its LED rows at
    // 4. We can't recover the intended offset from the clipboard, so after a
    // Python paste we shift each triple-quoted string block so its first row
    // aligns with the owning statement's indent. The shift is a single uniform
    // delta applied to every row of that block, so any meaningful relative
    // indentation WITHIN the string is preserved (only the block's baseline
    // moves). For LED art, where all rows share one indent, they all land on the
    // statement indent as intended.
    //
    // We classify each pasted line via the model's tokenizer rather than by
    // counting `"""` substrings: a line is "string content" iff its first
    // non-whitespace token is a String token. That skips comments (`# """`) and
    // ordinary strings that merely contain `"""`, which a naive `"""`-parity
    // scan would mis-handle. Non-string code lines set the current statement
    // indent and are never modified, so real multi-line code keeps its shape.
    const leadingOf = (s: string): string => (s.match(/^[ \t]*/) || [""])[0];
    const STANDARD_TOKEN_STRING = 2; // monaco StandardTokenType: Other0 Comment1 String2 RegEx3
    const isStringContentLine = (model: any, ln: number): boolean => {
        try {
            if (typeof model.forceTokenization === "function") model.forceTokenization(ln);
            const col = model.getLineFirstNonWhitespaceColumn(ln); // 1-based; 0 if blank/all-ws
            if (!col) return false;
            const tokens = model.getLineTokens(ln);
            if (!tokens || typeof tokens.getCount !== "function" || tokens.getCount() === 0) return false;
            const idx = tokens.findTokenIndexAtOffset(col - 1);
            return idx >= 0 && tokens.getStandardTokenType(idx) === STANDARD_TOKEN_STRING;
        } catch (e) {
            return false;
        }
    };
    const alignPastedStrings = (ed: any, range: any) => {
        try {
            if (languageOf(ed) !== "python") return;
            const model = typeof ed.getModel === "function" ? ed.getModel() : null;
            const R = win.monaco && win.monaco.Range;
            if (!model || !range || !R || range.endLineNumber <= range.startLineNumber) return;
            const edits: any[] = [];
            let stmtLen = 0;       // indent (in chars) of the current statement
            let sawCode = false;
            let inBlock = false;   // inside a triple-quoted string block
            let blockDelta = 0;    // uniform shift for the current block's rows
            for (let ln = range.startLineNumber; ln <= range.endLineNumber; ln++) {
                const text = model.getLineContent(ln);
                if (isStringContentLine(model, ln)) {
                    if (!sawCode) continue; // no anchoring statement seen yet
                    const curLen = leadingOf(text).length;
                    if (!inBlock) {
                        // First row of this string block anchors the shift: align
                        // it to the statement, then move every other row by the
                        // same delta (preserving the string's internal structure).
                        inBlock = true;
                        blockDelta = stmtLen - curLen;
                    }
                    if (blockDelta !== 0 && text.trim().length > 0) {
                        const newLen = Math.max(0, curLen + blockDelta);
                        if (newLen !== curLen) {
                            edits.push({ range: new R(ln, 1, ln, curLen + 1), text: " ".repeat(newLen) });
                        }
                    }
                } else if (text.trim().length > 0) {
                    stmtLen = leadingOf(text).length; // code line sets the statement indent
                    sawCode = true;
                    inBlock = false; // a code line ends any open string block
                }
                // blank lines: leave untouched, don't disturb statement/block state
            }
            if (edits.length) ed.executeEdits("ss-paste-align", edits);
        } catch (e) {
            pxt.debug("paste-fix alignPastedStrings failed: " + e);
        }
    };
    // sc-42832: swap Unicode spaces in the pasted range for plain spaces (see
    // UNICODE_SPACE_PATTERN). Runs before alignPastedStrings, whose indent
    // handling only recognises " " and "\t". Each match is one character, so the
    // paste range is still valid afterwards.
    const normalizePastedSpaces = (ed: any, range: any) => {
        try {
            if (SPACE_NORMALIZED_LANGUAGES.indexOf(languageOf(ed)) < 0) return;
            const model = typeof ed.getModel === "function" ? ed.getModel() : null;
            if (!model || !range || typeof model.findMatches !== "function") return;
            const matches = model.findMatches(UNICODE_SPACE_PATTERN, range, true, false, null, false);
            if (!matches || !matches.length) return;
            ed.executeEdits("ss-paste-spaces", matches.map((m: any) => ({ range: m.range, text: " " })));
        } catch (e) {
            pxt.debug("paste-fix normalizePastedSpaces failed: " + e);
        }
    };
    const hookEditor = (ed: any) => {
        try {
            if (!isMonacoEditor(ed) || ed._ssPasteHooked) return;
            ed._ssPasteHooked = true;
            // Capture the editor's own option baseline BEFORE we change anything,
            // so enforce() can restore it verbatim for non-Python languages.
            try {
                ed._ssBaseAI = ed.getOption(optIndex("autoIndent", EOPT_AUTO_INDENT_FALLBACK));
                ed._ssBaseFOP = ed.getOption(optIndex("formatOnPaste", EOPT_FORMAT_ON_PASTE_FALLBACK));
            } catch (e) { /* older api — enforce will no-op until baseline exists */ }
            enforce(ed);
            setTimeout(() => enforce(ed), 0); // model may attach a tick later
            if (typeof ed.onDidChangeModel === "function") ed.onDidChangeModel(() => enforce(ed));
            if (typeof ed.onDidChangeModelLanguage === "function") ed.onDidChangeModelLanguage(() => enforce(ed));
            ed.onDidChangeConfiguration(() => enforce(ed)); // re-enforce on any option reset
            if (typeof ed.onDidPaste === "function") {
                ed.onDidPaste((e: any) => {
                    const range = e && (e.range || e);
                    normalizePastedSpaces(ed, range);
                    alignPastedStrings(ed, range);
                });
            }
        } catch (e) {
            pxt.debug("paste-fix hookEditor failed: " + e);
        }
    };

    // Primary path: pxt's text editor is created lazily, so poll for it — but
    // only until it's hooked, then stop. Any later re-creation is caught by the
    // onDidCreateEditor subscription below (which is live by then), so we don't
    // need to keep polling for the lifetime of the page.
    const pv: any = projectView;
    if (pv) {
        const poll = setInterval(() => {
            try {
                const te = pv.textEditor;
                if (te && te.editor) {
                    hookEditor(te.editor);
                    if (te.editor._ssPasteHooked) clearInterval(poll);
                }
            } catch (e) {
                pxt.debug("paste-fix projectView poll failed: " + e);
            }
        }, 500);
    }

    // Secondary path: catch (re-)created editors via onDidCreateEditor.
    let attempts = 0;
    const trySubscribe = () => {
        const monaco = win.monaco;
        if (monaco && monaco.editor && typeof monaco.editor.onDidCreateEditor === "function") {
            try { monaco.editor.onDidCreateEditor((ed: any) => hookEditor(ed)); } catch (e) { }
            return;
        }
        if (++attempts > 400) return; // ~100s @ 250ms
        setTimeout(trySubscribe, 250);
    };
    trySubscribe();
}

// Skill Struck: pxt-core has no user control to hide the Python/JavaScript toolbox.
const MONACO_TOOLBOX_COLLAPSED = "ss-monaco-toolbox-collapsed";

function setupMonacoToolboxToggle(projectView: pxt.editor.IProjectView) {
    const win = window as any;
    if (win._ssMonacoToolboxToggleInstalled) return;
    win._ssMonacoToolboxToggleInstalled = true;

    const button = document.createElement("button");
    button.type = "button";
    button.className = "ss-monaco-toolbox-toggle";
    const icon = document.createElement("i");
    button.appendChild(icon);

    const render = (collapsed: boolean) => {
        const label = collapsed ? lf("Show toolbox") : lf("Hide toolbox");
        icon.className = `icon angle double ${collapsed ? "right" : "left"}`;
        button.title = label;
        button.setAttribute("aria-label", label);
        button.setAttribute("aria-expanded", String(!collapsed));
    };

    const setCollapsed = (collapsed: boolean) => {
        document.body.classList.toggle(MONACO_TOOLBOX_COLLAPSED, collapsed);
        render(collapsed);
        try { localStorage.setItem(MONACO_TOOLBOX_COLLAPSED, collapsed ? "1" : ""); } catch (e) { }
        // pxt lays out Monaco from the toolbox's offsetWidth on window resize.
        window.dispatchEvent(new Event("resize"));
    };

    button.addEventListener("click", () => {
        const collapsed = !document.body.classList.contains(MONACO_TOOLBOX_COLLAPSED);
        const pv = projectView as any;
        if (collapsed && pv && typeof pv.closeFlyout === "function") {
            try { pv.closeFlyout(); } catch (e) { }
        }
        setCollapsed(collapsed);
    });

    let stored = false;
    try { stored = localStorage.getItem(MONACO_TOOLBOX_COLLAPSED) === "1"; } catch (e) { }
    setCollapsed(stored);

    // #monacoEditorInner only exists once Monaco has rendered, and is recreated if it remounts.
    const mount = () => {
        const inner = document.getElementById("monacoEditorInner");
        if (inner && button.parentElement !== inner) inner.appendChild(button);
    };
    new MutationObserver(mount).observe(document.body, { childList: true, subtree: true });
    mount();
}

// Skill Struck: scan IndexedDB on init and delete script-cache entries
// whose `files` is missing or empty. Such entries are leftover poison from
// installs that ran against the broken proxy before the fallback shipped.
// One-time cleanup per page load; on subsequent loads the cache is clean
// and we're a no-op.
// Skill Struck: scan IndexedDB on init and delete compiled-hex cache entries
// ("hex-<sha256>" docs in the "hostcache" store) that hold HTML instead of a
// hex image. Before the static host served real 404s for missing
// /hexcache/<sha>.hex files, its SPA fallback returned index.html with 200 and
// pxt.hexloader persisted that HTML under the extension's sha. The cache has
// no expiry and is consulted before any network request, so every affected
// browser kept failing with "No hex start" even after the server was fixed.
// Deleting the entry is always safe: the next download simply re-fetches from
// the (now working) hexcache/cloud-compile path.
async function purgePoisonedHexCacheAsync(): Promise<void> {
    if (typeof indexedDB === "undefined" || !(indexedDB as any).databases) return;
    let dbInfos: { name?: string }[];
    try {
        dbInfos = await (indexedDB as any).databases();
    } catch (e) {
        pxt.debug("indexedDB.databases() failed: " + e);
        return;
    }
    // Same PXT-ownership heuristic as purgePoisonedScriptCacheAsync: the
    // "hostcache" table only exists alongside pxt-core's other stores.
    const PXT_COMPANION_STORES = ["texts", "headers", "github", "script"];
    const HEX_KEY = /^hex-[0-9a-f]{64}$/;
    const isPoisoned = (val: unknown): boolean => {
        if (typeof val !== "string") return true;
        if (/<!doctype|<html/i.test(val)) return true;
        let meta: { hex?: unknown };
        try {
            meta = JSON.parse(val);
        } catch (e) {
            return true;
        }
        const hex = meta && meta.hex;
        return !Array.isArray(hex)
            || hex.length === 0
            || typeof hex[0] !== "string"
            || hex[0].charAt(0) === "<";
    };
    for (const info of dbInfos) {
        if (!info.name) continue;
        await new Promise<void>((resolve) => {
            const openReq = indexedDB.open(info.name!);
            openReq.onsuccess = () => {
                const db = openReq.result;
                if (!db.objectStoreNames.contains("hostcache")) {
                    db.close();
                    resolve();
                    return;
                }
                const hasPxtCompanion = PXT_COMPANION_STORES.some(s => db.objectStoreNames.contains(s));
                if (!hasPxtCompanion) {
                    pxt.debug(`skipping non-PXT db with 'hostcache' store: ${info.name}`);
                    db.close();
                    resolve();
                    return;
                }
                let tx: IDBTransaction;
                try {
                    tx = db.transaction("hostcache", "readwrite");
                } catch (e) {
                    db.close();
                    resolve();
                    return;
                }
                const store = tx.objectStore("hostcache");
                const cursorReq = store.openCursor();
                let purged = 0;
                cursorReq.onsuccess = () => {
                    const cursor = cursorReq.result;
                    if (cursor) {
                        const value = cursor.value;
                        const id = value && value.id;
                        if (typeof id === "string" && HEX_KEY.test(id) && isPoisoned(value.val)) {
                            cursor.delete();
                            purged++;
                        }
                        cursor.continue();
                    } else {
                        if (purged > 0) pxt.debug(`purged ${purged} poisoned hex-cache entries from ${info.name}`);
                        db.close();
                        resolve();
                    }
                };
                cursorReq.onerror = () => { db.close(); resolve(); };
                tx.onerror = () => { try { db.close(); } catch { } resolve(); };
            };
            openReq.onerror = () => resolve();
            openReq.onblocked = () => resolve();
        });
    }
}

async function purgePoisonedScriptCacheAsync(): Promise<void> {
    if (typeof indexedDB === "undefined" || !(indexedDB as any).databases) return;
    let dbInfos: { name?: string }[];
    try {
        dbInfos = await (indexedDB as any).databases();
    } catch (e) {
        pxt.debug("indexedDB.databases() failed: " + e);
        return;
    }
    // Scope the purge to databases that look PXT-owned. pxt-core's workspace
    // DB co-locates "script" with a fixed set of other stores ("texts",
    // "headers", "github", "hostcache"); a same-origin IndexedDB that happens
    // to have a "script" store but none of these companions is not ours and
    // we leave it alone.
    const PXT_COMPANION_STORES = ["texts", "headers", "github", "hostcache"];
    for (const info of dbInfos) {
        if (!info.name) continue;
        await new Promise<void>((resolve) => {
            const openReq = indexedDB.open(info.name!);
            openReq.onsuccess = () => {
                const db = openReq.result;
                if (!db.objectStoreNames.contains("script")) {
                    db.close();
                    resolve();
                    return;
                }
                const hasPxtCompanion = PXT_COMPANION_STORES.some(s => db.objectStoreNames.contains(s));
                if (!hasPxtCompanion) {
                    pxt.debug(`skipping non-PXT db with 'script' store: ${info.name}`);
                    db.close();
                    resolve();
                    return;
                }
                let tx: IDBTransaction;
                try {
                    tx = db.transaction("script", "readwrite");
                } catch (e) {
                    db.close();
                    resolve();
                    return;
                }
                const store = tx.objectStore("script");
                const cursorReq = store.openCursor();
                let purged = 0;
                cursorReq.onsuccess = () => {
                    const cursor = cursorReq.result;
                    if (cursor) {
                        const value = cursor.value;
                        const files = value && value.files;
                        const isEmpty = !files
                            || typeof files !== "object"
                            || Object.keys(files).length === 0;
                        if (isEmpty) {
                            cursor.delete();
                            purged++;
                        }
                        cursor.continue();
                    } else {
                        if (purged > 0) pxt.debug(`purged ${purged} poisoned script-cache entries from ${info.name}`);
                        db.close();
                        resolve();
                    }
                };
                cursorReq.onerror = () => { db.close(); resolve(); };
                tx.onerror = () => { try { db.close(); } catch { } resolve(); };
            };
            openReq.onerror = () => resolve();
            openReq.onblocked = () => resolve();
        });
    }
}
