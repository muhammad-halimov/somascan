/**
 * Подписи в фише (контроль качества, `BetsyPrinter`): изображение — в ячейку «Semnatura» каждой строки своего
 * ответственного (`FISA_SIGNERS`):
 *
 *   контролёр  «Inginer controlul calitatii» / «Ing. Calitate» — подпись «Качества»; Armat 1, 2, 3, 5, 7, 8,
 *              Prec 1, 2, 3, 6, 8, 9;
 *   цех        «Sef atelier carcase armatura» — подпись «Цеха»; Armat 2, 9, Prec 2, 10.
 *
 * Строки по шаблонам Betsy — для сверки: подписанные строки сравниваются с ними.
 *
 * Фиша собрана из рамок (`FrameDocument`): ячейка подписи — рамка под заголовком «Semnatura» на высоте ответственного,
 * операция — последний номер в колонке «Nr» выше ответственного (рамка номера покрывает не всю строку: у Armat
 * в строке 7 под «7.» — пустая рамка). Повторная подпись заменяет прежнюю.
 *
 * РИСК: ответственный ищется по тексту («controlul calitatii», «Ing. Calitate», «Sef atelier carcase armatura»);
 * другой текст в шаблоне — строка не подписывается (предупреждение: подписаны не те строки).
 */
import { message, MessageError } from '@/shared/messages'
import { SIGNERS, type FisaKind, type FisaSigner } from '@/shared/protocol'
import { CELL_TOLERANCE, cellAt, FrameDocument, HEADERS, hasDrawing, labelOf, norm, type Frame, type SignatureImage } from '../FrameDocument'

/** Кто подписывает фишу: ответственный (подпись поля без двоеточия, регистра и диакритики), его строки, рисунок. */
interface SignerSpec {
  role: RegExp
  /** Строки ответственного в шаблонах фиши (номера операций). */
  rows: Record<FisaKind, readonly number[]>
  /** Изображение подписи в фише и имя рисунка. */
  part: string
  name: string
}

/** Подписи фиши: контролёр — подпись «Качества», начальник цеха арматурных каркасов — подпись «Цеха». */
export const FISA_SIGNERS: Record<FisaSigner, SignerSpec> = {
  inspector: {
    role: /^(inginer controlul calitatii|ing\.?\s*calitate)$/,
    rows: { armat: [1, 2, 3, 5, 7, 8], prec: [1, 2, 3, 6, 8, 9] },
    part: 'media/somasync-inspector.png',
    name: 'Semnatura control calitate',
  },
  atelier: {
    role: /^sef atelier carcase armatur[ai]$/,
    rows: { armat: [2, 9], prec: [2, 10] },
    part: 'media/somasync-atelier.png',
    name: 'Semnatura sef atelier carcase',
  },
}

/** Номер операции в колонке «Nr»: «1.», «10», «9». */
const ROW_NUMBER = /^(\d{1,2})\.?$/

/** Ячейка подписи ответственного и номер операции. */
interface SignCell {
  row: number
  cell: Frame
}

/** Подписанные строки каждого, кто подписывал, по возрастанию. */
export type SignedRows = Partial<Record<FisaSigner, number[]>>

/** Подписанная фиша. */
export interface SignedFisa {
  bytes: Uint8Array
  rows: SignedRows
}

/**
 * Ячейки «Semnatura» строк ответственного `role`.
 * @throws {MessageError} Нет колонки «Semnatura» или номеров операций.
 */
function signCells(frames: readonly Frame[], role: RegExp): SignCell[] {
  const header = frames.filter((f) => norm(f.text) === HEADERS.signature).sort((a, b) => a.y - b.y)[0]
  const below = header ? frames.filter((f) => f.y > header.y) : []
  const numbers = below.filter((f) => ROW_NUMBER.test(f.text))
  if (!header || !numbers.length) throw new MessageError(message('betsyPrint.signLayout'))
  // колонка «Nr» — самая левая: номера в других колонках (Serie, DoP) — не операции
  const left = Math.min(...numbers.map((f) => f.x))
  const rows = numbers
    .filter((f) => f.x - left <= CELL_TOLERANCE)
    .map((f) => ({ n: Number(ROW_NUMBER.exec(f.text)![1]), from: f.y }))
    .sort((a, b) => a.from - b.from)
  const out: SignCell[] = []
  for (const line of below.filter((f) => role.test(labelOf(f.text)))) {
    const row = rows.findLast((r) => r.from - CELL_TOLERANCE <= line.y)
    const cell = cellAt(frames, header, line.y)
    if (row && cell) out.push({ row: row.n, cell })
  }
  return out
}

const rowsOf = (cells: readonly SignCell[]) => [...new Set(cells.map((c) => c.row))].sort((a, b) => a - b)

/**
 * Ставит подписи в фишу: у каждого, чья подпись дана (`images`), — в его строки.
 * @throws {MessageError} Не фиша (`docxStructure`) или нет колонки «Semnatura» (`signLayout`).
 */
export async function signFisa(bytes: Uint8Array, images: Partial<Record<FisaSigner, SignatureImage>>): Promise<SignedFisa> {
  const doc = await FrameDocument.open(bytes, message('betsyPrint.docxStructure'))
  const frames = doc.frames()
  const rows: SignedRows = {}
  const edits: Array<readonly [Frame, string]> = []
  for (const signer of SIGNERS) {
    const image = images[signer]
    if (!image) continue
    const spec = FISA_SIGNERS[signer]
    const cells = signCells(frames, spec.role)
    rows[signer] = rowsOf(cells)
    if (!cells.length) continue
    const rId = await doc.addImage(spec.part, image.png)
    for (const { cell } of cells) {
      const size = FrameDocument.fit(image, cell)
      edits.push([cell, FrameDocument.withDrawing(cell, doc.drawing(rId, size, spec.name), size.heightTwips)])
    }
  }
  if (!edits.length) return { bytes, rows }
  doc.apply(edits)
  return { bytes: await doc.toBytes(), rows }
}

/** Строки, где стоит подпись каждого ответственного (проверка после записи). */
export async function signedRows(bytes: Uint8Array): Promise<Record<FisaSigner, number[]>> {
  const frames = (await FrameDocument.open(bytes, message('betsyPrint.docxStructure'))).frames()
  const signed = (signer: FisaSigner) => rowsOf(signCells(frames, FISA_SIGNERS[signer].role).filter((c) => hasDrawing(c.cell)))
  return Object.fromEntries(SIGNERS.map((s) => [s, signed(s)])) as Record<FisaSigner, number[]>
}
