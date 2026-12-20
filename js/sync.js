// MÓDULO DE SINCRONIZAÇÃO EM NUVEM (VPS + WHATSAPP + OBSIDIAN) — v2
// Correções em relação à v1:
// 1. Pull NÃO sobrescreve o estado local: faz mescla (merge) tarefa a tarefa.
// 2. Alteração local pendente (dirty) nunca é apagada por um pull.
// 3. Push com fila de reenvio (retry com backoff) em caso de falha.
// 4. Proteção contra "estado vazio atropela estado bom": antes de enviar,
//    compara com o remoto e mescla se o remoto estiver mais rico.
// 5. Botão mostra a hora da última sincronização real.
// 6. Cada estado carrega _syncUpdatedAt (relógio do aparelho que salvou),
//    usado para decidir o lado mais novo na mescla de campos escalares.

window.App = window.App || {};

(function (App) {
    const GITHUB_OWNER = "samuelafs333";
    const GITHUB_REPO = "planilha-tarefas-dados";
    const GITHUB_PATH = "state.json";
    const GITHUB_API = "https://api.github.com";
    const TOKEN_KEY = "planilha_sync_token";
    const URL_KEY = "planilha_sync_url";
    const LAST_SYNC_KEY = "planilha_sync_updated_at";
    const DIRTY_KEY = "planilha_sync_dirty";
    const LAST_OK_KEY = "planilha_sync_last_ok_at";

    let pushTimer = null;
    let retryTimer = null;
    let retryDelayMs = 5000;
    let isPulling = false;
    let isPushing = false;
    let applyingRemote = false;

    function getSyncUrl() { return GITHUB_API; }
    function getToken() {
        return (localStorage.getItem(TOKEN_KEY) || "").trim();
    }
    function isConfigured() {
        return Boolean(getToken());
    }
    function isDirty() {
        return localStorage.getItem(DIRTY_KEY) === "1";
    }
    function setDirty(value) {
        if (value) localStorage.setItem(DIRTY_KEY, "1");
        else localStorage.removeItem(DIRTY_KEY);
    }
    function markOk() {
        localStorage.setItem(LAST_OK_KEY, new Date().toISOString());
        retryDelayMs = 5000;
    }
    function lastOkLabel() {
        const raw = localStorage.getItem(LAST_OK_KEY);
        if (!raw) return "";
        const d = new Date(raw);
        if (isNaN(d.getTime())) return "";
        const hh = String(d.getHours()).padStart(2, "0");
        const mm = String(d.getMinutes()).padStart(2, "0");
        return ` às ${hh}:${mm}`;
    }

    function updateSyncButtonUI(status) {
        const btn = document.getElementById("btn-cloud-sync");
        if (!btn) return;
        const label = btn.querySelector(".btn-label");
        if (!isConfigured()) {
            btn.title = "Conectar sincronização com VPS / WhatsApp / Obsidian";
            btn.style.color = "";
            if (label) label.textContent = "Sync";
            return;
        }
        if (status === "syncing") {
            btn.title = "Sincronizando com o GitHub...";
            if (label) label.textContent = "Sync...";
        } else if (status === "error") {
            btn.title = "Erro na sincronização — tentando de novo automaticamente. Clique para verificar o token";
            btn.style.color = "#ef4444";
            if (label) label.textContent = "Sync !";
        } else if (isDirty()) {
            btn.title = "Alterações pendentes de envio — sincronizando...";
            btn.style.color = "#f59e0b";
            if (label) label.textContent = "Sync…";
        } else {
            btn.title = `Sincronizado com o GitHub${lastOkLabel()} — clique para gerenciar`;
            btn.style.color = "#10b981";
            if (label) label.textContent = "Sync ✓";
        }
    }

    function rerenderAll() {
        if (App.ui && App.ui.applyTheme) App.ui.applyTheme(App.state.theme);
        const notesTextarea = document.getElementById("notes-textarea");
        if (notesTextarea && document.activeElement !== notesTextarea) {
            notesTextarea.value = App.state.notesText || "";
        }
        if (App.tasks) {
            App.tasks.render();
            App.tasks.renderBonusTask();
            App.tasks.renderNotesTasks();
        }
        if (App.rpg) App.rpg.updateDashboard();
        if (App.history) App.history.render();
        if (App.shop) App.shop.render();
        if (App.motivation) App.motivation.render();
    }

    // ---------- Mescla de estados ----------
    function mergeTaskLists(localList, remoteList, samePeriod) {
        const byId = new Map();
        (remoteList || []).forEach((t) => byId.set(String(t.id), Object.assign({}, t)));
        (localList || []).forEach((t) => {
            const id = String(t.id);
            const remote = byId.get(id);
            if (!remote) {
                byId.set(id, Object.assign({}, t));
            } else {
                // Nome/pontos: vale o lado que salvou por último (decidido fora daqui
                // pela ordem dos argumentos). Conclusão: dentro do mesmo período,
                // marcada em qualquer aparelho continua marcada (OR) — desmarcar
                // de propósito num aparelho e sincronizar antes do outro puxar
                // continua funcionando porque o outro recebe o estado já mesclado.
                const merged = Object.assign({}, remote, t);
                if (samePeriod) merged.completed = Boolean(remote.completed || t.completed);
                byId.set(id, merged);
            }
        });
        return Array.from(byId.values());
    }

    function mergeStates(local, remote) {
        if (!remote || !Array.isArray(remote.tasks)) return local;
        if (!local || !Array.isArray(local.tasks)) return remote;

        const localTime = Date.parse(local._syncUpdatedAt || "") || 0;
        const remoteTime = Date.parse(remote._syncUpdatedAt || "") || 0;
        const newer = remoteTime > localTime ? remote : local;
        const older = newer === remote ? local : remote;

        const merged = Object.assign({}, older, newer);

        const sameDay = local.lastResetDate === remote.lastResetDate;
        const sameWeek = local.lastWeeklyResetDate === remote.lastWeeklyResetDate;
        merged.tasks = mergeTaskLists(newer.tasks, older.tasks, sameDay);
        merged.weeklyTasks = mergeTaskLists(newer.weeklyTasks, older.weeklyTasks, sameWeek);
        merged.monthlyTasks = mergeTaskLists(newer.monthlyTasks, older.monthlyTasks, sameDay);
        merged.notesTasks = mergeTaskLists(newer.notesTasks, older.notesTasks, true);

        // Histórico e compras: união por id, nada se perde.
        const unionById = (a, b) => {
            const map = new Map();
            (a || []).concat(b || []).forEach((item) => {
                if (item && item.id !== undefined) map.set(String(item.id), item);
            });
            return Array.from(map.values());
        };
        merged.history = unionById(older.history, newer.history);
        merged.purchaseHistory = unionById(older.purchaseHistory, newer.purchaseHistory);

        // Ouro/placares: vale o lado mais novo, mas nunca abaixo do outro
        // quando os dois são do mesmo dia (evita zerar por aparelho atrasado).
        if (sameDay) {
            merged.gold = Math.max(Number(local.gold || 0), Number(remote.gold || 0));
            merged.weeklyScore = Math.max(Number(local.weeklyScore || 0), Number(remote.weeklyScore || 0));
            merged.monthlyScore = Math.max(Number(local.monthlyScore || 0), Number(remote.monthlyScore || 0));
        }
        const streakOf = (s) => (s && s.streak) || { current: 0, best: 0 };
        merged.streak = Object.assign({}, streakOf(older), streakOf(newer), {
            best: Math.max(streakOf(local).best || 0, streakOf(remote).best || 0)
        });
        merged._syncUpdatedAt = new Date(Math.max(localTime, remoteTime) || Date.now()).toISOString();
        return merged;
    }

    function richness(state) {
        if (!state) return -1;
        return (
            (state.tasks || []).length * 10 +
            (state.tasks || []).filter((t) => t.completed).length * 5 +
            (state.history || []).length * 3 +
            Math.min(Number(state.gold || 0), 1000) / 100
        );
    }

    let remoteSha = null;
    function b64DecodeUtf8(b64) {
        const bin = atob(String(b64 || "").replace(/\s/g, ""));
        const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
        return new TextDecoder().decode(bytes);
    }
    function b64EncodeUtf8(text) {
        const bytes = new TextEncoder().encode(text);
        let bin = "";
        bytes.forEach((b) => { bin += String.fromCharCode(b); });
        return btoa(bin);
    }
    async function fetchRemote() {
        const res = await fetch(`${GITHUB_API}/repos/${GITHUB_OWNER}/${GITHUB_REPO}/contents/${GITHUB_PATH}`, {
            headers: { Authorization: `Bearer ${getToken()}`, Accept: "application/vnd.github+json" },
            cache: "no-store"
        });
        if (res.status === 404) { remoteSha = null; return { state: null, updatedAt: "" }; }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        remoteSha = data.sha || null;
        let parsed = null;
        try { parsed = JSON.parse(b64DecodeUtf8(data.content)); } catch (_) {}
        return { state: parsed && parsed.state ? parsed.state : parsed, updatedAt: (parsed && parsed.updatedAt) || data.sha || "" };
    }

    function applyMerged(merged) {
        applyingRemote = true;
        try {
            const validated = App.store.validateBackupData({ state: merged });
            App.state = validated.state;
            localStorage.setItem(App.store.STORAGE_KEY, JSON.stringify(App.state));
            rerenderAll();
        } finally {
            applyingRemote = false;
        }
    }

    async function pushNow() {
        if (!isConfigured() || isPulling || isPushing) return false;
        isPushing = true;
        updateSyncButtonUI("syncing");
        try {
            // Proteção: se o remoto estiver mais rico que o local (ex.: aparelho
            // recém-aberto com estado padrão), mescla antes de enviar.
            try {
                const remoteData = await fetchRemote();
                if (remoteData && remoteData.state && richness(remoteData.state) > richness(App.state)) {
                    applyMerged(mergeStates(App.state, remoteData.state));
                }
            } catch (_) {
                // Sem leitura do remoto, segue para a tentativa de envio.
            }

            App.state._syncUpdatedAt = new Date().toISOString();
            const payload = { state: App.state, updatedAt: App.state._syncUpdatedAt };
            const body = {
                message: "sync: atualizar estado da planilha",
                content: b64EncodeUtf8(JSON.stringify(payload))
            };
            if (remoteSha) body.sha = remoteSha;
            const res = await fetch(`${GITHUB_API}/repos/${GITHUB_OWNER}/${GITHUB_REPO}/contents/${GITHUB_PATH}`, {
                method: "PUT",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${getToken()}`,
                    Accept: "application/vnd.github+json"
                },
                body: JSON.stringify(body)
            });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const data = await res.json();
            if (data && data.content && data.content.sha) remoteSha = data.content.sha;
            localStorage.setItem(LAST_SYNC_KEY, payload.updatedAt);
            setDirty(false);
            markOk();
            updateSyncButtonUI("ok");
            return true;
        } catch (err) {
            console.warn("[Sync] Erro ao enviar estado:", err);
            updateSyncButtonUI("error");
            scheduleRetry();
            return false;
        } finally {
            isPushing = false;
        }
    }

    function scheduleRetry() {
        if (!isConfigured()) return;
        clearTimeout(retryTimer);
        retryTimer = setTimeout(() => {
            if (isDirty()) pushNow();
            else pullNow({ silent: true });
        }, retryDelayMs);
        retryDelayMs = Math.min(retryDelayMs * 2, 120000);
    }

    function schedulePush() {
        if (!isConfigured() || applyingRemote) return;
        setDirty(true);
        updateSyncButtonUI("pending");
        clearTimeout(pushTimer);
        pushTimer = setTimeout(pushNow, 600);
    }

    async function pullNow({ silent = true } = {}) {
        if (!isConfigured() || isPulling || isPushing) return false;
        // Nunca puxar por cima de alteração local ainda não enviada:
        // primeiro envia (o push já mescla com o remoto), depois puxa.
        if (isDirty()) return pushNow();
        isPulling = true;
        if (!silent) updateSyncButtonUI("syncing");
        try {
            const data = await fetchRemote();
            const remoteUpdatedAt = data && data.updatedAt ? data.updatedAt : "";
            const localUpdatedAt = localStorage.getItem(LAST_SYNC_KEY) || "";
            if (data && data.state && Array.isArray(data.state.tasks) && remoteUpdatedAt !== localUpdatedAt) {
                applyMerged(mergeStates(App.state, data.state));
                if (remoteUpdatedAt) localStorage.setItem(LAST_SYNC_KEY, remoteUpdatedAt);
            }
            markOk();
            updateSyncButtonUI("ok");
            return true;
        } catch (err) {
            console.warn("[Sync] Erro ao buscar estado:", err);
            updateSyncButtonUI("error");
            scheduleRetry();
            return false;
        } finally {
            isPulling = false;
        }
    }

    async function openSyncConfig() {
        const currentToken = getToken();
        const msg = currentToken
            ? "Sincronização ativa com o GitHub (repositório privado de dados).\n\nCole um novo token para atualizar, clique em OK com o atual para sincronizar agora, ou apague tudo e clique em OK para desconectar:"
            : "Cole o token do GitHub (fine-grained, só com permissão de leitura/escrita de conteúdo no repositório privado planilha-tarefas-dados):";

        const input = window.prompt(msg, currentToken);
        if (input === null) return;

        const trimmed = input.trim();
        if (!trimmed) {
            localStorage.removeItem(TOKEN_KEY);
            localStorage.removeItem(LAST_SYNC_KEY);
            setDirty(false);
            updateSyncButtonUI("off");
            if (App.ui) App.ui.toast("Sincronização em nuvem desconectada.", { type: "info" });
            return;
        }

        localStorage.setItem(TOKEN_KEY, trimmed);
        localStorage.removeItem(URL_KEY);
        localStorage.removeItem(LAST_SYNC_KEY);

        // Primeira conexão: mescla local + remoto (nada é descartado) e envia o resultado.
        setDirty(true);
        const ok = await pushNow();
        if (App.ui) {
            App.ui.toast(
                ok
                    ? "Conectado ao GitHub! Suas tarefas agora sincronizam pelo repositório privado."
                    : "Não foi possível conectar. Verifique o token e tente novamente.",
                { type: ok ? "success" : "error", duration: 5000 }
            );
        }
    }

    function init() {
        if (App.store && typeof App.store.save === "function" && !App.store._syncWrapped) {
            const originalSave = App.store.save;
            App.store.save = function () {
                originalSave.apply(this, arguments);
                schedulePush();
            };
            App.store._syncWrapped = true;
        }

        const btn = document.getElementById("btn-cloud-sync");
        if (btn) btn.addEventListener("click", openSyncConfig);

        updateSyncButtonUI(isConfigured() ? "ok" : "off");

        if (isConfigured()) {
            if (isDirty()) pushNow();
            else pullNow({ silent: true });
        }

        document.addEventListener("visibilitychange", () => {
            if (document.visibilityState === "visible" && isConfigured()) {
                if (isDirty()) pushNow();
                else pullNow({ silent: true });
            }
        });
        window.addEventListener("online", () => {
            if (isConfigured() && isDirty()) pushNow();
        });
        setInterval(() => {
            if (document.visibilityState === "visible" && isConfigured() && !isDirty()) {
                pullNow({ silent: true });
            }
        }, 25000);
    }

    App.sync = { init, pullNow, pushNow, openSyncConfig, isConfigured, mergeStates };

    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", init);
    } else {
        init();
    }
})(window.App);
