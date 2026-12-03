import fs from 'fs';
import path from 'path';
import { normalize } from './blocklist';

/**
 * Marcas com prioridade na curadoria: a oferta de uma marca da lista ganha pontos no
 * ranking. Uma por linha em .local/marcas.txt: "nike" usa o bônus padrão (BRAND_BONUS),
 * "nike = 20" usa um bônus próprio. Linhas com # são comentários. Maiúsculas e acentos
 * não importam. O arquivo é relido quando muda: não precisa reiniciar o bot.
 *
 * A marca é ignorada quando é só citada ("capinha para iPhone", "compatível com Samsung",
 * "estilo Nike"). Roupa/calçado sem marca da lista é marcado como roupa genérica.
 */
export const BRANDS_FILE = path.resolve(process.cwd(), '.local', 'marcas.txt');
export const DEFAULT_BRAND_BONUS = 15;

const TEMPLATE = `# Marcas com prioridade no Promoliza: uma por linha. Linhas com # são ignoradas.
# "marca" usa o bônus padrão (BRAND_BONUS, 15 pontos); "marca = 20" usa bônus próprio.
# Maiúsculas e acentos não importam. O bot relê este arquivo sozinho ao salvar.

# Roupas, calçados e acessórios
nike
adidas
puma
mizuno
asics
olympikus
new balance
under armour
fila
lacoste
tommy hilfiger
calvin klein
levi's
levis
oakley
ray ban
reserva
hering
ralph lauren
colcci
crocs
havaianas

# Eletrônicos
apple
iphone
ipad
airpods
samsung
xiaomi
redmi
motorola
jbl
sony
lg
philips
logitech
lenovo
dell
asus
acer
kingston
sandisk
amazfit

# Casa
electrolux
brastemp
consul
oster
arno
tramontina
mondial
wap

# Beleza
natura
boticario
eudora
loreal
nivea
`;

// Palavras que, logo antes da marca, indicam que ela é só citada e não o produto.
const MENTION_BEFORE =
  /(?:^|[^a-z0-9])(?:compativel|compativeis|para|pra|estilo|inspirad[oa]s?|tipo|similar|capa|capas|capinha|capinhas|case|pelicula|peliculas)(?:[^a-z0-9]+(?:com|de|do|da|ao|a))?[^a-z0-9]+$/;

const CLOTHING =
  /(?:^|[^a-z0-9])(?:camisetas?|camisas?|calcas?|bermudas?|shorts?|vestidos?|saias?|blusas?|blusinhas?|moletons?|jaquetas?|casacos?|regatas?|leggings?|pijamas?|cuecas?|sutias?|tenis|sapatos?|sapatenis|sandalias?|chinelos?|botas?|bones?|jeans|polos?)(?![a-z0-9])/;

export interface BrandRule {
  name: string;
  bonus: number;
  pattern: RegExp;
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function parseBrands(content: string, defaultBonus = DEFAULT_BRAND_BONUS): BrandRule[] {
  return content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .map((line) => {
      const [rawName, rawBonus] = line.split('=').map((part) => part.trim());
      const bonus = rawBonus === undefined ? defaultBonus : Number(rawBonus);
      const words = normalize(rawName).split(/[^a-z0-9]+/).filter(Boolean);
      if (words.length === 0 || !Number.isFinite(bonus)) return null;
      const pattern = new RegExp(`(?:^|[^a-z0-9])(${words.map(escapeRegex).join('[^a-z0-9]+')})(?![a-z0-9])`, 'g');
      return { name: rawName, bonus, pattern };
    })
    .filter((rule): rule is BrandRule => rule !== null);
}

export interface ProductClass {
  /** Marca da lista que é o produto (não só citada), ou null. */
  brand: string | null;
  bonus: number;
  /** Roupa ou calçado. */
  clothing: boolean;
}

/** Marca e tipo do produto a partir do texto da oferta (e do nome no link). */
export function classifyProduct(rules: BrandRule[], ...texts: string[]): ProductClass {
  const haystack = texts.map(normalize).join('\n');
  const clothing = CLOTHING.test(haystack);
  for (const rule of rules) {
    for (const match of haystack.matchAll(rule.pattern)) {
      const start = (match.index ?? 0) + match[0].length - match[1].length;
      const before = haystack.slice(Math.max(0, start - 30), start);
      if (MENTION_BEFORE.test(before)) continue;
      return { brand: rule.name, bonus: rule.bonus, clothing };
    }
  }
  return { brand: null, bonus: 0, clothing };
}

let cached: { file: string; mtimeMs: number; defaultBonus: number; rules: BrandRule[] } | null = null;

/** Marcas atuais do arquivo (cria o arquivo com uma lista inicial se não existir). */
export function loadBrands(file = BRANDS_FILE, defaultBonus = DEFAULT_BRAND_BONUS): BrandRule[] {
  try {
    if (!fs.existsSync(file)) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, TEMPLATE, 'utf8');
    }
    const { mtimeMs } = fs.statSync(file);
    if (!cached || cached.file !== file || cached.mtimeMs !== mtimeMs || cached.defaultBonus !== defaultBonus) {
      cached = { file, mtimeMs, defaultBonus, rules: parseBrands(fs.readFileSync(file, 'utf8'), defaultBonus) };
    }
    return cached.rules;
  } catch {
    console.warn(`[Promoliza] Não foi possível ler ${file}; seguindo sem marcas prioritárias.`);
    return cached?.rules ?? [];
  }
}
