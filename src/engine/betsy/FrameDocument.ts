/**
 * Документ Betsy (`.docx`): Betsy собирает страницу из рамок (`w:framePr`) — каждая надпись — абзац в рамке со своим
 * местом на странице (`w:x`, `w:y`, `w:w`, `w:h` в twips), у ячейки таблицы — рамка с линиями и рамка с текстом
 * поверх. Здесь — то, что нужно и рапорту лаборатории (`BetsyReport`), и фише контроля качества
 * (`print/FisaSignature`, `print/FisaDocx`): чтение и запись `.docx`, рамки по месту и ячейка таблицы под заголовком
 * колонки, правка абзацев, подпись изображением в ячейку.
 */
import fs from 'node:fs'
import JSZip from 'jszip'
import { MessageError, type Message } from '@/shared/messages'
import { cleanText, deburr } from '@/shared/names'
import { escapeXml, unescapeXml, xmlAttr as attr } from '../xml'

/** Абзац в рамке. */
export interface Frame {
  /** Место абзаца в `document.xml`. */
  start: number
  end: number
  xml: string
  /** Рамка, twips. */
  x: number
  y: number
  w: number
  h: number
  text: string
}

/** Прогон (`w:r`) абзаца. */
export interface Run {
  start: number
  end: number
  /** `<w:rPr>…</w:rPr>` или пусто. */
  rPr: string
  text: string
  /** Только свойства и один `<w:t>`: такой прогон можно разрезать. */
  simple: boolean
  /** Только свойства и перенос строки или табуляция: такой прогон можно убрать целиком. */
  space: boolean
}

/** Подпись: PNG и его размер в пикселях. */
export interface SignatureImage {
  png: Uint8Array
  width: number
  height: number
}

/** Размер рисунка в ячейке, twips. */
export interface DrawingSize {
  widthTwips: number
  heightTwips: number
}

/** Заголовки колонок таблицы операций (как их сравнивает `norm`). */
export const HEADERS = {
  date: 'data',
  signature: 'semnatura',
} as const

/** Рамки одной колонки и одной строки таблицы — с этой точностью по месту, twips. */
export const CELL_TOLERANCE = 20

/** Части `.docx`. */
const DOCUMENT = 'word/document.xml'
const RELS = 'word/_rels/document.xml.rels'
const TYPES = '[Content_Types].xml'

const NS = {
  wp: 'http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing',
  r: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
  a: 'http://schemas.openxmlformats.org/drawingml/2006/main',
  pic: 'http://schemas.openxmlformats.org/drawingml/2006/picture',
  image: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/image',
}

/** EMU в одном twip. */
const EMU_PER_TWIP = 635
/** Поля подписи внутри ячейки, twips; у низкой ячейки поля сверху и снизу — не больше этой доли высоты. */
const SIGNATURE_PAD = 60
const SIGNATURE_PAD_SHARE = 0.08

/** Абзацы документа (вложенных абзацев у Betsy нет). */
const PARAGRAPH = /<w:p\b[^>]*?(?:\/>|>[\s\S]*?<\/w:p>)/g
/** Прогоны абзаца (`<w:rPr>` и `<w:rStyle>` сюда не попадают: после `w:r` — буква). */
const RUN = /<w:r\b[^>]*?(?:\/>|>[\s\S]*?<\/w:r>)/g

/** Свойства абзаца и свойства прогона (или знака абзаца). */
const PPR = /<w:pPr\b[^>]*>[\s\S]*?<\/w:pPr>/
export const RPR = /<w:rPr\b[^>]*>[\s\S]*?<\/w:rPr>|<w:rPr\b[^>]*\/>/

/** Свойства абзаца: `<w:pPr>…</w:pPr>` или пусто. */
export const pPrOf = (xml: string) => PPR.exec(xml)?.[0] ?? ''

/** Текст для сравнения: без диакритики и регистра, пробелы схлопнуты. */
export const norm = (text: string) => deburr(cleanText(text)).toLowerCase()

/** Подпись поля: текст рамки без двоеточия на конце. */
export const labelOf = (text: string) => norm(text).replace(/\s*:$/, '')

/** Текст прогона или абзаца: `<w:t>`, перенос строки — «\n», табуляция — «\t» (свойства абзаца не в счёт). */
export function textOf(xml: string): string {
  let out = ''
  for (const m of xml.replace(PPR, '').matchAll(/<w:t\b[^>]*>([\s\S]*?)<\/w:t>|<w:br\b[^>]*\/>|<w:cr\b[^>]*\/>|<w:tab\b[^>]*\/>/g)) {
    if (m[1] !== undefined) out += unescapeXml(m[1])
    else out += m[0].startsWith('<w:tab') ? '\t' : '\n'
  }
  return out
}

/** Части прогона, которые можно разнести по своим прогонам: текст, перенос строки, табуляция. */
const RUN_PART = /<w:t\b[^>]*>[^<]*<\/w:t>|<w:t\b[^>]*\/>|<w:(?:br|cr|tab)\b[^>]*\/>/g
const SPACE_PART = /^<w:(?:br|cr|tab)\b[^>]*\/>$/

/** Содержимое прогона без `<w:r>` и свойств. */
const innerOf = (xml: string, rPr: string) => xml.replace(/^<w:r\b[^>]*>/, '').replace(/<\/w:r>$/, '').replace(rPr, '')

/** Прогоны абзаца с местом в нём. */
export function runsOf(paragraph: string): Run[] {
  return [...paragraph.matchAll(RUN)].map((m) => {
    const xml = m[0]
    const rPr = RPR.exec(xml)?.[0] ?? ''
    const inner = innerOf(xml, rPr)
    return { start: m.index, end: m.index + xml.length, rPr, text: textOf(xml), simple: /^<w:t\b[^>]*>[^<]*<\/w:t>$/.test(inner) || inner === '', space: SPACE_PART.test(inner) }
  })
}

/**
 * Абзац, где прогон из нескольких частей (текст, переносы строк, табуляции) разнесён на прогоны по одной части с тем
 * же оформлением: Betsy пишет ячейку одним прогоном («…decofrare ………N/mm2», перенос, «b)…»), а заменяется часть.
 * Прогоны с другим содержимым (рисунок, поле) — как были.
 */
export function splitRuns(paragraph: string): string {
  return paragraph.replace(RUN, (xml) => {
    const open = /^<w:r\b[^>]*>/.exec(xml)?.[0]
    if (!open || !xml.endsWith('</w:r>')) return xml
    const rPr = RPR.exec(xml)?.[0] ?? ''
    const inner = innerOf(xml, rPr)
    const parts = inner.match(RUN_PART) ?? []
    // между частями — ничего, кроме пробелов разметки
    if (parts.length < 2 || inner.replace(RUN_PART, '').trim()) return xml
    return parts.map((part) => `${open}${rPr}${part}</w:r>`).join('')
  })
}

/** Прогон с текстом. */
export const runXml = (rPr: string, text: string) => `<w:r>${rPr}<w:t xml:space="preserve">${escapeXml(text)}</w:t></w:r>`

/**
 * Вставляет `element` в свойства абзаца перед первым из `followers` (порядок элементов `w:pPr` задан схемой),
 * прежний такой элемент убирается. Свойства знака абзаца (`w:rPr`) не трогаются.
 */
function setPPr(pPr: string, name: string, element: string, followers: readonly string[]): string {
  const open = /^<w:pPr\b[^>]*>/.exec(pPr)?.[0] ?? '<w:pPr>'
  let inner = pPr ? pPr.slice(open.length, -'</w:pPr>'.length) : ''
  const rPr = RPR.exec(inner)
  const tail = rPr ? inner.slice(rPr.index) : ''
  inner = (rPr ? inner.slice(0, rPr.index) : inner).replace(new RegExp(`<w:${name}\\b[^>]*?(?:/>|>[\\s\\S]*?</w:${name}>)`, 'g'), '')
  const next = followers.map((f) => new RegExp(`<w:${f}\\b`).exec(inner)?.index ?? -1).filter((i) => i >= 0)
  const at = next.length ? Math.min(...next) : inner.length
  return `${open}${inner.slice(0, at)}${element}${inner.slice(at)}${tail}</w:pPr>`
}

/** Элементы `w:pPr` после `w:spacing` и после `w:jc`. */
const AFTER_JC = ['textDirection', 'textAlignment', 'textboxTightWrap', 'outlineLvl', 'divId', 'cnfStyle', 'sectPr', 'pPrChange']
const AFTER_SPACING = ['ind', 'contextualSpacing', 'mirrorIndents', 'suppressOverlap', 'jc', ...AFTER_JC]

/** Размер PNG из заголовка (`IHDR`) или `null`, если это не PNG. */
export function pngSize(bytes: Uint8Array): { width: number; height: number } | null {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  if (bytes.length < 24 || signature.some((b, i) => bytes[i] !== b)) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const width = view.getUint32(16)
  const height = view.getUint32(20)
  return width && height ? { width, height } : null
}

/** Подпись из файла (PNG в папке данных программы): файла нет или это не PNG — `null`. */
export function readSignature(file: string): SignatureImage | null {
  const png = fs.existsSync(file) ? new Uint8Array(fs.readFileSync(file)) : null
  const size = png && pngSize(png)
  return png && size ? { png, ...size } : null
}

/** Есть ли в ячейке рисунок. */
export const hasDrawing = (frame: Frame) => /<w:drawing\b/.test(frame.xml)

/**
 * Ячейка таблицы в колонке заголовка `column` на высоте `y`: рамка не дальше `tolerance` от заголовка по горизонтали
 * и от `y` по высоте, ближайшая по горизонтали к заголовку (у ячейки — рамка с линиями и рамка с текстом поверх:
 * рамка с текстом ближе по месту к заголовку).
 */
export function cellAt(frames: readonly Frame[], column: Frame, y: number, tolerance = CELL_TOLERANCE): Frame | undefined {
  return frames
    .filter((f) => Math.abs(f.x - column.x) <= tolerance && Math.abs(f.y - y) <= tolerance)
    .sort((a, b) => Math.abs(a.x - column.x) - Math.abs(b.x - column.x))[0]
}

/** `.docx`: архив и текст `word/document.xml`. */
export interface DocxParts {
  zip: JSZip
  xml: string
}

/**
 * Читает `.docx`: архив и `word/document.xml`.
 * @param notDocx Ошибка, если это не `.docx` (не архив или в нём нет `word/document.xml`).
 * @throws {MessageError} Не `.docx`.
 */
export async function readDocx(bytes: Uint8Array, notDocx: Message): Promise<DocxParts> {
  let zip: JSZip
  try {
    zip = await JSZip.loadAsync(bytes)
  } catch {
    throw new MessageError(notDocx)
  }
  const xml = await zip.file(DOCUMENT)?.async('string')
  if (!xml) throw new MessageError(notDocx)
  return { zip, xml }
}

/** `.docx` в байтах; `xml` — новый `word/document.xml` (без него — архив как есть). */
export function docxBytes(zip: JSZip, xml?: string): Promise<Uint8Array> {
  if (xml !== undefined) zip.file(DOCUMENT, xml)
  return zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
}

/** Документ Betsy из рамок. */
export class FrameDocument {
  private readonly zip: JSZip
  private xml: string
  /** Следующий номер рисунка (`wp:docPr`): у каждого рисунка документа — свой. */
  private nextDrawing = 0

  private constructor(zip: JSZip, xml: string) {
    this.zip = zip
    this.xml = xml
  }

  /**
   * Читает документ.
   * @param notDocx Ошибка, если это не `.docx`.
   * @throws {MessageError} Не `.docx`.
   */
  static async open(bytes: Uint8Array, notDocx: Message): Promise<FrameDocument> {
    const { zip, xml } = await readDocx(bytes, notDocx)
    return new FrameDocument(zip, xml)
  }

  /** Рамки документа по порядку. */
  frames(): Frame[] {
    const frames: Frame[] = []
    for (const m of this.xml.matchAll(PARAGRAPH)) {
      const frame = /<w:framePr\b[^>]*>/.exec(pPrOf(m[0]))?.[0]
      if (!frame) continue
      const num = (name: string) => Number(attr(frame, `w:${name}`) ?? NaN)
      frames.push({ start: m.index, end: m.index + m[0].length, xml: m[0], x: num('x'), y: num('y'), w: num('w'), h: num('h'), text: textOf(m[0]).trim() })
    }
    return frames
  }

  /** Заменяет абзацы рамок (`[рамка, новый абзац]`) — с конца документа, места выше не сдвигаются. */
  apply(edits: ReadonlyArray<readonly [Frame, string]>): void {
    for (const [frame, xml] of [...edits].sort((a, b) => b[0].start - a[0].start)) this.xml = this.xml.slice(0, frame.start) + xml + this.xml.slice(frame.end)
    this.xml = FrameDocument.withNamespaces(this.xml)
    this.zip.file(DOCUMENT, this.xml)
  }

  /** Документ в байтах. */
  toBytes(): Promise<Uint8Array> {
    return docxBytes(this.zip)
  }

  /**
   * Кладёт изображение в документ (`word/<part>`; повторная запись заменяет его) — связь и тип PNG.
   * @returns Id связи для рисунка.
   */
  async addImage(part: string, png: Uint8Array): Promise<string> {
    this.zip.file(`word/${part}`, png)
    let rels = (await this.zip.file(RELS)?.async('string')) ?? '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"></Relationships>'
    const known = [...rels.matchAll(/<Relationship\b[^>]*>/g)].map((m) => m[0]).find((tag) => attr(tag, 'Target') === part)
    if (known) return attr(known, 'Id')!
    const taken = new Set([...rels.matchAll(/\bId="([^"]*)"/g)].map((m) => m[1]))
    let n = 1
    while (taken.has(`rIdSomasync${n}`)) n++
    const rId = `rIdSomasync${n}`
    rels = rels.replace(/<\/Relationships>\s*$/, `<Relationship Id="${rId}" Type="${NS.image}" Target="${part}"/></Relationships>`)
    this.zip.file(RELS, rels)
    const types = (await this.zip.file(TYPES)?.async('string')) ?? ''
    if (types && !/<Default\b[^>]*Extension="png"/i.test(types)) this.zip.file(TYPES, types.replace(/(<Types\b[^>]*>)/, '$1<Default Extension="png" ContentType="image/png"/>'))
    return rId
  }

  /** Рисунок прогоном: изображение связи `rId`, размер, имя. */
  drawing(rId: string, { widthTwips, heightTwips }: DrawingSize, name: string): string {
    this.nextDrawing ||= Math.max(0, ...[...this.xml.matchAll(/<wp:docPr\b[^>]*\bid="(\d+)"/g)].map((m) => Number(m[1]))) + 1
    const docPr = this.nextDrawing++
    const [cx, cy] = [widthTwips * EMU_PER_TWIP, heightTwips * EMU_PER_TWIP]
    return (
      `<w:r><w:rPr><w:noProof/></w:rPr><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0">` +
      `<wp:extent cx="${cx}" cy="${cy}"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:docPr id="${docPr}" name="${name}"/>` +
      `<wp:cNvGraphicFramePr><a:graphicFrameLocks xmlns:a="${NS.a}" noChangeAspect="1"/></wp:cNvGraphicFramePr>` +
      `<a:graphic xmlns:a="${NS.a}"><a:graphicData uri="${NS.pic}"><pic:pic xmlns:pic="${NS.pic}">` +
      `<pic:nvPicPr><pic:cNvPr id="0" name="${name}.png"/><pic:cNvPicPr/></pic:nvPicPr>` +
      `<pic:blipFill><a:blip r:embed="${rId}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill>` +
      `<pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr>` +
      `</pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`
    )
  }

  /**
   * Размер подписи в ячейке, twips: вписана с полями, пропорции сохранены. Поля сверху и снизу у низкой ячейки
   * уже (доля высоты): иначе в строке на одну надпись подпись едва видна.
   */
  static fit(image: SignatureImage, frame: Frame): DrawingSize {
    const maxW = Math.max(1, frame.w - 2 * SIGNATURE_PAD)
    const maxH = Math.max(1, frame.h - 2 * Math.min(SIGNATURE_PAD, Math.round(frame.h * SIGNATURE_PAD_SHARE)))
    const scale = Math.min(maxW / image.width, maxH / image.height)
    return { widthTwips: Math.round(image.width * scale), heightTwips: Math.round(image.height * scale) }
  }

  /** Рисунок в ячейке: прежний рисунок убирается, новый (`heightTwips` высотой) — по центру ячейки. */
  static withDrawing(frame: Frame, drawing: string, heightTwips: number): string {
    const runs = runsOf(frame.xml).filter((r) => /<w:drawing\b/.test(frame.xml.slice(r.start, r.end)))
    let xml = frame.xml
    for (const r of [...runs].reverse()) xml = xml.slice(0, r.start) + xml.slice(r.end)
    const before = Math.max(0, Math.floor((frame.h - heightTwips) / 2) - SIGNATURE_PAD / 2)
    const pPr = pPrOf(xml)
    const fixed = setPPr(setPPr(pPr, 'spacing', `<w:spacing w:before="${before}" w:after="0" w:line="240" w:lineRule="auto"/>`, AFTER_SPACING), 'jc', '<w:jc w:val="center"/>', AFTER_JC)
    xml = pPr ? xml.replace(pPr, fixed) : xml.replace(/^(<w:p\b[^>]*>)/, `$1${fixed}`)
    return xml.replace(/<\/w:p>$/, `${drawing}</w:p>`)
  }

  /** Пространства имён рисунка (`wp`, `r`) — в корне документа, если их там нет. */
  private static withNamespaces(xml: string): string {
    return xml.replace(/<w:document\b[^>]*>/, (tag) => {
      let out = tag
      for (const prefix of ['wp', 'r'] as const) if (!out.includes(`xmlns:${prefix}=`)) out = out.replace(/>$/, ` xmlns:${prefix}="${NS[prefix]}">`)
      return out
    })
  }
}
