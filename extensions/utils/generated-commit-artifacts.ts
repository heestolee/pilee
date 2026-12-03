export type GeneratedCommitArtifactReason = "i18n-locale" | "i18n-source" | "i18n-generated" | "graphql-operation";

/** Shared size-accounting policy, not permission to stage, delete, or skip hooks. */
export function generatedCommitArtifactReason(path: string): GeneratedCommitArtifactReason | undefined {
	const normalized = path.replace(/\\/g, "/").replace(/^\.\//u, "");
	if (/(^|\/)(?:public\/)?locales\/[^/]+\/[^/]+\.(?:json|ya?ml)$/u.test(normalized)) return "i18n-locale";
	if (/(^|\/)(?:i18n|l10n|localization)\/source\/[^/]+\.json$/u.test(normalized)) return "i18n-source";
	if (/(^|\/)(?:i18n|l10n|localization)\/generated-types\.[cm]?[tj]sx?$/u.test(normalized)) return "i18n-generated";
	// Only collector-shaped, content-addressed documents; ordinary GraphQL sources still count.
	if (/(^|\/)allowed-operations\/(?:[^/]+\/)+[^/]+\.[a-f0-9]{64}\.graphql$/u.test(normalized)) return "graphql-operation";
	return undefined;
}
