/**
 * Геометрия просмотра изображения (подпись на всё окно): вписывание, границы сдвига, масштаб к точке.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ImageGeometry, NO_OFFSET } from '../src/components/ui/ImageGeometry'

const FRAME = { width: 400, height: 300 }

test('изображение вписывается в рамку целиком, пропорции сохраняются; до загрузки — заглушка 4:3', () => {
  // подпись шире рамки: упирается в ширину
  assert.deepEqual(new ImageGeometry({ width: 1600, height: 400 }, FRAME).layout(), { width: 400, height: 100 })
  // высокое изображение: упирается в высоту
  assert.deepEqual(new ImageGeometry({ width: 100, height: 300 }, FRAME).layout(), { width: 100, height: 300 })
  assert.deepEqual(new ImageGeometry(null, FRAME).layout(), { width: 400, height: 300 })
  assert.deepEqual(new ImageGeometry({ width: 0, height: 0 }, FRAME).layout(), { width: 400, height: 300 })
})

test('масштаб — от целого изображения до MAX_SCALE', () => {
  assert.equal(ImageGeometry.clampScale(0.2), ImageGeometry.MIN_SCALE)
  assert.equal(ImageGeometry.clampScale(2), 2)
  assert.equal(ImageGeometry.clampScale(99), ImageGeometry.MAX_SCALE)
})

test('сдвиг: за края не утащить, до любого края дотянуться; где изображение меньше рамки — по центру', () => {
  const geometry = new ImageGeometry({ width: 1600, height: 400 }, FRAME)
  // при масштабе 1 изображение 400×100 — сдвигать некуда
  assert.deepEqual(geometry.clampOffset({ x: 50, y: 50 }, 1), NO_OFFSET)
  // при масштабе 2 — 800×200: по ширине до ±200, по высоте меньше рамки — по центру
  assert.deepEqual(geometry.clampOffset({ x: 500, y: 80 }, 2), { x: 200, y: 0 })
  assert.deepEqual(geometry.clampOffset({ x: -500, y: -80 }, 2), { x: -200, y: 0 })
  // при масштабе 4 — 1600×400: по высоте до ±50
  assert.deepEqual(geometry.clampOffset({ x: 10, y: -80 }, 4), { x: 10, y: -50 })
})

test('масштаб к точке: точка изображения под указателем остаётся на месте', () => {
  const focus = { x: 100, y: -40 }
  const offset = ImageGeometry.zoomOffset(NO_OFFSET, 1, 2, focus)
  assert.deepEqual(offset, { x: -100, y: 40 })
  // точка изображения под указателем до и после: (focus - offset) / scale
  assert.deepEqual({ x: (focus.x - offset.x) / 2, y: (focus.y - offset.y) / 2 }, { x: focus.x, y: focus.y })
  // к центру рамки — без сдвига
  assert.deepEqual(ImageGeometry.zoomOffset(NO_OFFSET, 1, 3, NO_OFFSET), { x: 0, y: 0 })
})
