export function normalize(value: string): string {
  return value.toLowerCase().replace(/[\s_]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
}

export function appName(owner: string, agent: string, machine: string, override?: string): string {
  const parts = [owner, agent, machine].map(normalize);
  if (override === undefined && parts.some(part => !/^[a-z0-9-]+$/.test(part))) {
    throw new Error('Owner, agent and machine must each contain only letters, digits and hyphens after normalization');
  }
  const name = override === undefined ? `${parts.join('-')}-bot` : normalize(override);
  if (!/^[a-z0-9-]+$/.test(name)) throw new Error(`Invalid bot name '${name}': use lowercase letters, digits and hyphens`);
  if (!name.endsWith('-bot')) throw new Error(`Bot name '${name}' must end in -bot so the identity is recognizable as a bot`);
  if (name.length > 34) throw new Error(`Bot name '${name}' exceeds 34 characters. Use a shorter --machine or an explicit shorter --name.`);
  return name;
}
