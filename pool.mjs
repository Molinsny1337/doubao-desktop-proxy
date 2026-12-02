import { resolveModel as desktopModel } from './models.mjs';
import { listOfficialModels, askOfficial } from './official.mjs';
import { refreshCredentials } from './oauth.mjs';
import { ApiError } from './proxy.mjs';

export function createPoolBackend(store, {
  listModels = listOfficialModels, send = askOfficial, refresh = refreshCredentials,
} = {}) {
  return async (header, signal) => {
    // HTTP headers carry ASCII. Percent-encoding also supports local Unicode aliases.
    let alias;
    if (header !== undefined) {
      try { alias = decodeURIComponent(header); }
      catch { throw new ApiError(400, 'invalid_account_alias', 'X-Doubao-Account 包含无效的编码。'); }
    }
    const account = await store.credentialsFor(alias, async (current) => {
      signal.throwIfAborted();
      if (current.expiresAt > Date.now() + 60_000) return null;
      if (!current.refreshToken || current.refreshExpiresAt && current.refreshExpiresAt <= Date.now()) {
        if (current.expiresAt > Date.now()) return null;
        throw new ApiError(401, 'account_login_required', '账号授权已过期，请重新运行 account login。');
      }
      return refresh(current);
    });
    // Pin the token, catalog and session creation to this one account for the entire request.
    const catalog = (await listModels(account.accessToken, signal)).map(({ id, name }) => ({ id, label: name }));
    function resolveModel(input) {
      const exact = catalog.find(entry => entry.id === input);
      if (exact) return exact;
      const label = desktopModel(input)?.label ?? input;
      const matches = catalog.filter(entry => entry.label.toLowerCase() === label.trim().toLowerCase());
      if (matches.length === 1) return matches[0];
      return undefined;
    }
    return {
      owner: 'doubao-work', models: catalog, resolveModel,
      async ask({ messages, model, signal: requestSignal }) {
        const prompt = messages.length === 1 ? messages[0].content :
          messages.map(({role, content}) => '[' + role + ']\n' + content).join('\n\n');
        return send({ token: account.accessToken, modelId: model, prompt, signal: requestSignal });
      },
    };
  };
}
