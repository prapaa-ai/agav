/** Only trusted preferences and the AWS environment select the account and endpoint. */
export function bedrockRoute(profile = process.env.AWS_PROFILE) {
  return {
    region: process.env.AWS_REGION ?? process.env.AWS_DEFAULT_REGION ?? "",
    profile,
  };
}

export const BEDROCK_SONNET = "anthropic.claude-sonnet-4-6";
export const BEDROCK_HAIKU = "anthropic.claude-haiku-4-5-20251001-v1:0";
export const BEDROCK_OPUS = "anthropic.claude-opus-4-6-v1";

export function defaultBedrockModel(): string {
  // Other source regions need an explicit profile. Never silently widen to global.
  return /^(us-east-[12]|us-west-2)$/.test(bedrockRoute().region) ? `us.${BEDROCK_SONNET}` : "";
}

export function bedrockConfigurationError(model: string, selectedProfile?: string): string | null {
  const { region, profile } = bedrockRoute(selectedProfile);
  if (!/^[a-z]{2}(?:-[a-z0-9]+)+-\d+$/.test(region)) {
    return "Set AWS_REGION to a Bedrock source region, for example us-east-1.";
  }
  if (profile !== undefined && (typeof profile !== "string" || !profile.trim() || profile.trim() !== profile)) {
    return "Set bedrockProfile or AWS_PROFILE to a valid profile name, or unset both to use the AWS credential chain.";
  }
  if (profile === undefined) {
    const { AWS_ACCESS_KEY_ID: id, AWS_SECRET_ACCESS_KEY: secret, AWS_SESSION_TOKEN: token } = process.env;
    if ((id !== undefined || secret !== undefined || token !== undefined) && (!id?.trim() || !secret?.trim())) {
      return "Incomplete AWS environment credentials. Set both AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY.";
    }
    if (id?.startsWith("ASIA") && !token?.trim()) {
      return "Set AWS_SESSION_TOKEN when using temporary AWS credentials.";
    }
  }
  if (typeof model !== "string" || !model || model === "." || model === ".." || /\s/.test(model)) {
    return "Choose a Bedrock model or inference profile for this region with --model.";
  }
  return null;
}
