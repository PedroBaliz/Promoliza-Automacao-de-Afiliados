import fs from 'fs';
import path from 'path';
import { findBlockedTerm, parseBlocklist } from './blocklist';

/**
 * Limites diários por categoria: no máximo N ofertas de uma categoria por dia (ex.: perfume).
 * Uma categoria por linha em .local/limites-diarios.txt:
 *
 *   perfume: 6 | perfume* | parfum* | lattafa
 *
 * Nome, limite e os termos que reconhecem a categoria, separados por "|". Os termos seguem a
 * mesma regra da lista de palavras bloqueadas ("palavra", "prefixo*", "expressão inteira"),
 * comparados com o texto e o link da oferta. O arquivo é relido quando muda; se não existir,
 * é criado com perfume e beleza. Limite 0 bloqueia a categoria.
 */
export const DAILY_CAPS_FILE = path.resolve(process.cwd(), '.local', 'limites-diarios.txt');

const TEMPLATE = `# Limites diários por categoria. Uma por linha:  nome: limite | termo | termo | ...
# Os termos seguem a regra da lista de palavras bloqueadas (palavra, prefixo*, expressão).
# Maiúsculas e acentos não importam. O bot relê este arquivo sozinho ao salvar.
perfume: 6 | perfume* | parfum* | colonia | colonias | eau de | edp | edt | body splash | fragrancia* | lattafa | armaf | afnan | al wataniah | maison alhambra | rasasi | ajmal | club de nuit | khamrah
beleza: 5 | shampoo* | condicionador capilar | condicionador para cabelo | shampoo e condicionador | hidratante* | protetor solar | protetores solares | serum | mascara capilar | creme de pentear | creme facial | creme corporal | creme para maos | oleo capilar | sabonete facial | sabonete liquido | tonico facial | esfoliante* | demaquilante* | maquiagem | batom* | gloss | blush | corretivo* | base liquida | rimel | delineador* | esmalte para unha* | esmaltes para unha* | risque | colorama | desodorante* | escova secadora | chapinha | prancha de cabelo | boticario | natura cosmeticos | natura ekos | natura tododia | natura chronos | natura lumina | eudora | avon | cerave | principia | wella | kerastase | loreal | l oreal | la roche posay | vichy | nivea | neutrogena | truss | siage
`;

export interface CategoryCap {
  name: string;
  limit: number;
  rules: ReturnType<typeof parseBlocklist>;
}

export function parseDailyCaps(content: string): CategoryCap[] {
  const caps: CategoryCap[] = [];
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const match = line.match(/^([^:|]+):\s*(\d+)\s*\|(.+)$/);
    if (!match) {
      console.warn(`[Promoliza] Linha ignorada em limites-diarios.txt (formato: nome: limite | termos): ${line}`);
      continue;
    }
    const rules = parseBlocklist(match[3].split('|').map((term) => term.trim()).join('\n'));
    if (rules.length > 0) caps.push({ name: match[1].trim(), limit: Number(match[2]), rules });
  }
  return caps;
}

/** Primeira categoria com limite que reconhece a oferta, ou null. */
export function matchCategory(caps: CategoryCap[], ...texts: string[]): CategoryCap | null {
  return caps.find((cap) => findBlockedTerm(cap.rules, ...texts) !== null) ?? null;
}

let cached: { file: string; mtimeMs: number; caps: CategoryCap[] } | null = null;

/** Limites atuais do arquivo (cria o arquivo de exemplo, já com perfume, se não existir). */
export function loadDailyCaps(file = DAILY_CAPS_FILE): CategoryCap[] {
  try {
    if (!fs.existsSync(file)) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, TEMPLATE, 'utf8');
    }
    const { mtimeMs } = fs.statSync(file);
    if (!cached || cached.file !== file || cached.mtimeMs !== mtimeMs) {
      cached = { file, mtimeMs, caps: parseDailyCaps(fs.readFileSync(file, 'utf8')) };
    }
    return cached.caps;
  } catch {
    console.warn(`[Promoliza] Não foi possível ler ${file}; seguindo sem limites por categoria.`);
    return cached?.caps ?? [];
  }
}
