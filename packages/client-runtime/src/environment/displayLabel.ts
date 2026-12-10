interface LabelledEnvironment {
  readonly environmentId: string;
  readonly label: string;
  readonly displayUrl?: string | null;
}

export function environmentDisplayAddress(environment: LabelledEnvironment) {
  if (!environment.displayUrl) return environment.environmentId;
  try {
    return new URL(environment.displayUrl).host || environment.environmentId;
  } catch {
    return environment.environmentId;
  }
}

export function environmentDisplayLabels(
  environment: LabelledEnvironment,
  environments: readonly LabelledEnvironment[],
) {
  const duplicates = environments.filter(
    (other) =>
      other.environmentId !== environment.environmentId && other.label === environment.label,
  );
  const address = environmentDisplayAddress(environment);
  const secondary = duplicates.some((other) => environmentDisplayAddress(other) === address)
    ? environment.environmentId
    : address;
  return { primary: environment.label, secondary: duplicates.length ? secondary : "" };
}

export function environmentDisplayLabel(
  environment: LabelledEnvironment,
  environments: readonly LabelledEnvironment[],
) {
  const { primary, secondary } = environmentDisplayLabels(environment, environments);
  return secondary ? `${primary} · ${secondary}` : primary;
}
