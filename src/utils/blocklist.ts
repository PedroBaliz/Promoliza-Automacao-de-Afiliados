import fs from 'fs';
import path from 'path';

/**
 * Palavras bloqueadas: ofertas cujo texto (ou nome do produto no link) tem uma delas
 * não são publicadas. Uma por linha em .local/palavras-bloqueadas.txt; linhas com #
 * são comentários. Maiúsculas e acentos não importam ("Relógio" = "relogio").
 * - "barraca"   bloqueia só a palavra inteira (não pega "barracas").
 * - "barraca*"  bloqueia tudo que começa assim ("barraca", "barracas").
 * - "capa de celular" bloqueia a expressão.
 * O arquivo é relido quando muda: não precisa reiniciar o bot.
 */
export const BLOCKLIST_FILE = path.resolve(process.cwd(), '.local', 'palavras-bloqueadas.txt');

const TEMPLATE = `# Palavras bloqueadas do Promoliza: uma por linha. Linhas com # são ignoradas.
# Maiúsculas e acentos não importam. O bot relê este arquivo sozinho ao salvar.
#   barraca          -> só a palavra inteira
#   barraca*         -> tudo que começa com "barraca" (barracas, barraquinha não)
#   capa de celular  -> a expressão inteira
`;

export function normalize(text: string): string {
  return text.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

interface Rule {
  term: string;
  pattern: RegExp;
}

export function parseBlocklist(content: string): Rule[] {
  return content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .map((term) => {
      const prefix = term.endsWith('*');
      const words = normalize(prefix ? term.slice(0, -1) : term)
        .split(/[^a-z0-9]+/)
        .filter(Boolean);
      if (words.length === 0) return null;
      const body = words.map(escapeRegex).join('[^a-z0-9]+');
      const pattern = new RegExp(`(?:^|[^a-z0-9])${body}${prefix ? '' : '(?![a-z0-9])'}`);
      return { term, pattern };
    })
    .filter((rule): rule is Rule => rule !== null);
}

/** Devolve a primeira palavra bloqueada encontrada nos textos, ou null. */
export function findBlockedTerm(rules: Rule[], ...texts: string[]): string | null {
  const haystack = texts.map(normalize).join('\n');
  return rules.find((rule) => rule.pattern.test(haystack))?.term ?? null;
}

let cached: { file: string; mtimeMs: number; rules: Rule[] } | null = null;

/** Regras atuais do arquivo (cria o arquivo de exemplo se não existir). */
export function loadBlocklist(file = BLOCKLIST_FILE): Rule[] {
  try {
    if (!fs.existsSync(file)) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, TEMPLATE, 'utf8');
    }
    const { mtimeMs } = fs.statSync(file);
    if (!cached || cached.file !== file || cached.mtimeMs !== mtimeMs) {
      cached = { file, mtimeMs, rules: parseBlocklist(fs.readFileSync(file, 'utf8')) };
    }
    return cached.rules;
  } catch {
    console.warn(`[Promoliza] Não foi possível ler ${file}; seguindo sem palavras bloqueadas.`);
    return cached?.rules ?? [];
  }
}
