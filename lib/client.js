/**
 * Client entry.
 *
 * DSH loads this through `window.__ModuleLoader__.load({ id, factory })` and hands the factory a
 * `require` for the host's shared React. The panel UI is intentionally minimal here: this
 * repository is the skeleton, and the interesting decisions live on the host side. A full UI can
 * be lifted from the sub2api plugin once the gateway layer is settled.
 * @module dsh-api/client
 */
window.__ModuleLoader__.load({
  id: "dsh-api",
  factory: (require) => {
    const React = require("react");
    const h = React.createElement;

    /**
     * Call the plugin's own routes.
     * @param {string} path
     * @param {{method?: string, body?: any}} [options]
     */
    async function call(path, options = {}) {
      const init = { method: options.method ?? "GET", headers: {} };
      if (options.body !== undefined) {
        init.headers["Content-Type"] = "application/json";
        init.body = JSON.stringify(options.body);
      }
      const response = await fetch(`/api/dshapi${path}`, init);
      const payload = await response.json().catch(() => ({ ok: false, error: `HTTP ${response.status}` }));
      if (payload.ok === false) throw new Error(payload.error ?? "请求失败");
      return payload.data;
    }

    /**
     * The settings card: enough to sign in and see whether the token and catalogue exist.
     * @param {{state: any, onSignIn: (input: any) => Promise<void>}} props
     */
    function Panel({ state, onSignIn }) {
      const [username, setUsername] = React.useState("");
      const [password, setPassword] = React.useState("");
      const [busy, setBusy] = React.useState(false);
      const [error, setError] = React.useState("");

      const submit = async () => {
        setBusy(true);
        setError("");
        try {
          await onSignIn({ username, password });
          setPassword("");
        } catch (problem) {
          setError(problem instanceof Error ? problem.message : String(problem));
        } finally {
          setBusy(false);
        }
      };

      if (state === null || state === undefined) return h("div", { "data-sub2api": "" }, "加载中…");

      if (state.loggedIn === true) {
        const quota = typeof state.quota === "number" ? state.quota : null;
        const perUnit = Number(state.quotaPerUnit) || 500000;
        return h("div", { "data-sub2api": "" },
          h("div", null, `已登录：${state.username ?? "(未命名)"}`),
          h("div", null, quota === null
            ? "额度：读取失败"
            : `额度：${quota}（约 ${(quota / perUnit).toFixed(2)} 美元）`),
          h("div", null, `模型：${(state.models?.models ?? []).length} 个可选`),
          h("div", null, `令牌：${state.hasKey ? state.keyMasked : "未创建"}`),
        );
      }

      return h("div", { "data-sub2api": "" },
        h("div", null, "用一个 New API 站点账号登录，插件会自动建令牌并同步模型"),
        h("input", {
          placeholder: "用户名或邮箱", value: username,
          onChange: (event) => setUsername(event.target.value),
        }),
        h("input", {
          placeholder: "密码", type: "password", value: password,
          onChange: (event) => setPassword(event.target.value),
        }),
        h("button", { type: "button", disabled: busy, onClick: submit },
          busy ? "登录中…" : "登录"),
        error === "" ? null : h("div", { role: "alert" }, error),
      );
    }

    /** Register the settings section with the host. */
    function apply(ctx) {
      const section = ctx.get?.("sections");
      if (section?.register === undefined) return;

      section.register({
        id: "newapi",
        title: "dsh-api",
        render: () => h(Panel, {
          state: null,
          onSignIn: (input) => call("/auth", { method: "POST", body: input }),
        }),
      });
    }

    const exports_ = { apply, Panel, call };
    return exports_;
  },
});
