export function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Matches a control whose accessible name contains the user-supplied text literally. */
export function literalLabelPattern(value: string): RegExp {
  return new RegExp(escapeRegex(value.trim()), "i");
}

/** Matches a shot/tile count control such as "4", "4 shots" or "4 tiles", but not "40" or "1:4". */
export function shotCountPattern(count: number): RegExp {
  return new RegExp(`^\\s*${count}(?:\\s*(?:shots?|tiles?|images?|cenas?|planos?))?\\s*$`, "i");
}

/**
 * Submit buttons must be named exactly with a submit verb. A substring match would also hit
 * "New character", "Create scene" (the opener) or the "Grid Architect" navigation link.
 */
export const SAVE_LABEL = /^\s*(?:save|create|done|confirm|salvar|criar|concluir|confirmar|enregistrer|créer|valider|confirmer)\s*$/i;
export const GENERATE_LABEL = /^\s*(?:generate|run|gerar|executar|générer|lancer)\s*$/i;

export function normalizeText(value: string | null | undefined, max: number): string {
  return (value ?? "").replace(/\s+/g, " ").trim().slice(0, max);
}

export function dedupeBy<T>(items: T[], key: (item: T) => string): T[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    const id = key(item).toLowerCase();
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

const FAILURE_TEXT = /generation failed|couldn't generate|unable to generate|not enough (?:ai )?credits|blocked by policy|try again|no se (?:ha podido|pudo) generar|error al generar|puntos insuficientes|int[eé]ntalo de nuevo|falha na gera[cç][aã]o|tente novamente/gi;

/** How many Flow failure messages the page text contains (each card counts separately). */
export function failureSignalCount(text: string): number {
  return text.match(FAILURE_TEXT)?.length ?? 0;
}
