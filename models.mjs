// A null label leaves the desktop's current selection in place.
export const models = [
  { id: 'doubao', label: null },
  { id: 'auto', label: '自动' },
  { id: 'doubao-2.1-lite', label: '豆包 2.1 Lite' },
  { id: 'doubao-2.1-pro', label: '豆包 2.1 Pro' },
  { id: 'deepseek-v4.1-flash', label: 'DeepSeek V4.1 Flash' },
  { id: 'glm-5.4', label: 'GLM 5.4' },
  { id: 'qwen-4-max', label: 'Qwen 4 Max' },
  { id: 'kimi-k3.1-pro', label: 'Kimi K3.1 Pro' },
  { id: 'kimi-k3.1-pro-high-speed', label: 'Kimi K3.1 Pro 高速' },
  { id: 'kimi-k3', label: 'Kimi K3' },
  { id: 'glm-5.3', label: 'GLM 5.3' },
  { id: 'glm-5.3-flash', label: 'GLM 5.3 Flash' },
  { id: 'deepseek-v4-pro', label: 'DeepSeek V4 Pro' },
  { id: 'qwen-3.8-max', label: 'Qwen 3.8 Max' },
  { id: 'qwen-3.8-flash', label: 'Qwen 3.8 Flash' },
  { id: 'step-5', label: 'Step 5' },
  { id: 'mimo-v2.6-pro', label: 'MiMo V2.6 Pro' },
  { id: 'mimo-v2.6-flash', label: 'MiMo V2.6 Flash' },
];

export function resolveModel(input) {
  if (typeof input !== 'string') return undefined;
  const name = input.trim().toLowerCase();
  return models.find(({ id, label }) => id === name || label?.toLowerCase() === name);
}
