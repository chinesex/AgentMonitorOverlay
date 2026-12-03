import type { Id } from "@amo-studio/protocol";

export const DSH_GATEWAY_KEY_ENV = "AMO_DSH_GATEWAY_API_KEY";
export const dshGatewayRoute = (id: Id): string => `xplatform-${id}`;

export function dshGatewayUrl(input: string): URL {
  const url = new URL(input);
  url.pathname = url.pathname.replace(/\/+$/, "") || "/v1";
  return url;
}

/** The dedicated ACP process gets one pi-ai route alongside DSH's existing DeepSeek adapter. */
export function gatewayPatchYaml(provider: string, label: string, baseUrl: string, models: readonly string[], first: string, images: ReadonlySet<string>): string {
  return [
    "- id: llm-pi-ai",
    "  config:",
    "    providers:",
    `      ${provider}:`,
    `        displayName: ${JSON.stringify(label)}`,
    "        api: openai-completions",
    `        baseURL: ${JSON.stringify(dshGatewayUrl(baseUrl).href)}`,
    `        apiKeyEnv: ${DSH_GATEWAY_KEY_ENV}`,
    "        models:",
    ...models.flatMap((model) => [`          - id: ${JSON.stringify(model)}`, ...(images.has(model) ? ['            input: ["text", "image"]'] : [])]),
    "- id: acp",
    "  config:",
    `    provider: ${JSON.stringify(provider)}`,
    `    model: ${JSON.stringify(first)}`,
    "",
  ].join("\n");
}
