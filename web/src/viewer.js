// 3D-Viewer für .stl, .3mf, .obj, .off, .amf und die Vorschau von .scad-Dateien. Läuft im eingebetteten Chromium (JCEF)
// der IDE; das Plugin steuert ihn über window.scadSphere, Rückmeldungen gehen per window.scadSphereHost.send.
import './passiveWheel.js'
import {
  AmbientLight, BackSide, Box3, BufferGeometry, Color, DirectionalLight, DoubleSide, EdgesGeometry, Float32BufferAttribute,
  FrontSide, GridHelper, Group, Line, LineBasicMaterial, LineSegments, Mesh, MeshBasicMaterial, MeshPhongMaterial, Object3D, Points, PointsMaterial,
  OrthographicCamera, PerspectiveCamera, Plane, PlaneGeometry, Raycaster, Scene, ShapeGeometry, ShapePath, Sphere, SphereGeometry,
  Vector2, Vector3, WebGLRenderer, Euler, CylinderGeometry, Matrix4, Quaternion, CanvasTexture, Sprite, SpriteMaterial, SRGBColorSpace,
} from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import { STLLoader } from 'three/addons/loaders/STLLoader.js'
import { ThreeMFLoader } from 'three/addons/loaders/3MFLoader.js'
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js'
import { MTLLoader } from 'three/addons/loaders/MTLLoader.js'
import { AMFLoader } from 'three/addons/loaders/AMFLoader.js'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { PLYLoader } from 'three/addons/loaders/PLYLoader.js'
import { parseOff } from './offLoader.js'
import { readFilaments, applyFilaments } from './filaments.js'
import { findThinWalls } from './thinWalls.js'
import { sectionSegments, placePins, inside, distanceToSegments, intervalsAlong } from './splitPins.js'
import { GIFEncoder, quantize, applyPalette } from 'gifenc'
import { findIslands, bestOrientations, proposeCuts, scoreOrientation } from './printTools.js'

// OpenSCAD und Slicer denken mit Z nach oben.
Object3D.DEFAULT_UP.set(0, 0, 1)

const init = window.__scadSphereInit || {}
const labels = init.labels || {}
const host = window.scadSphereHost || { send() {} }
const $ = (id) => document.getElementById(id)

const settings = {
  colors: true,
  edges: false,
  grid: true,
  ortho: false,
  bed: true,
  parts: true,
  transformRows: ['origin', 'move', 'rotate', 'scale'],
  transformOrigin: ['mid', 'mid', 'min'],
  printAngle: 45,
  printMaterial: 'PLA',
  printMinWall: 0.8,
  dimensions: false,
  splitConnector: 'pins',
  ...readStored(),
}

const view = $('view')
let renderer
try {
  renderer = new WebGLRenderer({ antialias: true, preserveDrawingBuffer: true })
} catch (error) {
  // Ohne WebGL (z. B. abgeschaltete GPU im eingebetteten Browser) bleibt nur ein Hinweis
  const empty = $('empty')
  empty.textContent = labels.noWebGl || 'WebGL is not available.'
  empty.hidden = false
  const noop = () => {}
  window.scadSphere = { setFaceTextEnabled: noop, clearFaceText: noop, load: noop, setTools: noop, setTheme: noop, setStatus: noop, showEmpty: noop, setMessages: noop, expandMessages: noop, fit: noop, snapshot: noop, state: noop, setBed: noop, setAnimation: noop, setPalette: noop, previewColor: noop }
  host.send({ type: 'error', message: String(error) })
  host.send({ type: 'ready' })
  throw error
}
renderer.setPixelRatio(window.devicePixelRatio || 1)
renderer.localClippingEnabled = true
view.appendChild(renderer.domElement)

const scene = new Scene()
const perspective = new PerspectiveCamera(30, 1, 0.1, 100000)
const orthographic = new OrthographicCamera(-1, 1, 1, -1, -100000, 100000)
let camera = settings.ortho ? orthographic : perspective
perspective.position.set(80, -170, 130)
orthographic.position.copy(perspective.position)

// Grundlicht plus ein Licht von der Kamera aus, damit jede Seite gut lesbar bleibt. Das Kameralicht hängt
// immer an der aktiven Kamera (beide Kameras sind in der Szene, zwei Lichter wären doppelt so hell).
const ambient = new AmbientLight(0xffffff, 1.2)
const keyLight = new DirectionalLight(0xffffff, 0.8)
keyLight.position.set(-1, -2, 3)
const headlight = new DirectionalLight(0xffffff, 1.6)
headlight.position.set(0.4, 0.6, 0)
headlight.target.position.set(0, 0, -1)
scene.add(ambient, keyLight, perspective, orthographic)
camera.add(headlight, headlight.target)

const controls = new OrbitControls(camera, renderer.domElement)
controls.enableDamping = false
controls.screenSpacePanning = true
controls.zoomToCursor = true
controls.addEventListener('change', requestRender)

let theme = { model: '#f9d72c', grid: '#c9ccd6', gridMajor: '#a8adbd', edges: '#2b2d30', dark: false }
let model = null        // Group mit den Meshes des aktuellen Modells
let edges = null        // Kanten, erst beim Einschalten berechnet
let grid = null
let bounds = null       // Box3 des Modells
let hasModel = false
let modelHasColors = false
let loadId = 0
let overlay = null      // Teile mit # (hervorgehoben) und % (Hintergrund), nicht Teil des Modells
let caretOverlay = null // Aufruf an der Schreibmarke im Editor, ebenfalls nicht Teil des Modells
let caretId = 0
let modelVersion = 0   // zählt hoch, wenn sich Lage oder Sichtbarkeit der Teile ändert (gemerkte Netze verwerfen)
let caretUrl = null     // zuletzt verlangte Hervorhebung: kommt sie, während ein Modell noch lädt, wird sie danach neu gesetzt
const CARET_COLOR = '#3d8bff'

// --- Zeichnen bei Bedarf (kein Dauer-Loop, die IDE soll ruhig bleiben) ---

let renderPending = false
function requestRender() {
  if (renderPending) return
  renderPending = true
  requestAnimationFrame(() => {
    renderPending = false
    updateLabelScales()
    renderer.render(scene, camera)
    updateMeasureLabel()
    updateKeptButtons()
  })
}

function resize() {
  const width = view.clientWidth || 1
  const height = view.clientHeight || 1
  renderer.setSize(width, height, false)
  perspective.aspect = width / height
  perspective.updateProjectionMatrix()
  updateOrthoFrustum()
  requestRender()
}

function updateOrthoFrustum() {
  const width = view.clientWidth || 1
  const height = view.clientHeight || 1
  // Ausschnitt so groß wie der der Perspektive im Abstand des Drehpunkts
  const distance = orthographic.position.distanceTo(controls.target) || 100
  const halfHeight = distance * Math.tan((perspective.fov * Math.PI) / 360)
  orthographic.top = halfHeight
  orthographic.bottom = -halfHeight
  orthographic.left = -halfHeight * (width / height)
  orthographic.right = halfHeight * (width / height)
  orthographic.updateProjectionMatrix()
}

new ResizeObserver(resize).observe(view)

// --- Laden ---

let currentFormat = null

async function load({ url, format, keepCamera, overlayUrl, mtl, resourceBase, fileKey, up }) {
  const id = ++loadId
  currentFormat = format
  if (fileKey !== undefined && fileKey !== currentFileKey) {
    currentFileKey = fileKey
    hiddenParts.clear()
    clearKept()
    upAxis = ['x', 'y', 'z'].includes(up) ? up : 'z'
  }
  let response
  try {
    response = await fetch(url, { cache: 'no-store' })
    if (!response.ok) throw new Error(`${response.status} ${response.statusText}`)
  } catch (error) {
    if (id === loadId) showError(String(error.message || error))
    return
  }
  const data = TEXT_FORMATS.has(format) ? await response.text() : await response.arrayBuffer()
  // Materialdateien der OBJ (fehlende überspringen: dann eben in der Modellfarbe)
  const mtlTexts = []
  for (const mtlUrl of (format === 'obj' && mtl) || []) {
    try {
      const mtlResponse = await fetch(mtlUrl, { cache: 'no-store' })
      if (mtlResponse.ok) mtlTexts.push(await mtlResponse.text())
    } catch {
      // weiter ohne
    }
  }
  if (id !== loadId) return
  let object
  try {
    object = format === 'gltf' || format === 'glb' ? await parseGltf(data, resourceBase) : parse(format, data, { mtlTexts, resourceBase })
  } catch (error) {
    if (id !== loadId) return
    showError(labels.parseError ? `${labels.parseError}\n${error.message || error}` : String(error))
    return
  }
  let overlayObject = null
  if (overlayUrl) {
    try {
      const overlayResponse = await fetch(overlayUrl, { cache: 'no-store' })
      if (overlayResponse.ok) overlayObject = styleOverlay(new ThreeMFLoader().parse(await overlayResponse.arrayBuffer()))
    } catch {
      // ohne Hervorhebungen weiter
    }
    if (id !== loadId) return
  }
  setModel(object, keepCamera && hasModel)
  if (overlayObject) {
    overlay = upWrap(overlayObject)
    orient(overlay)
    scene.add(overlay)
    applySection()
    requestRender()
  }
  if (caretUrl) setCaret(caretUrl)
  for (const resolve of loadWaiters.splice(0)) resolve()
}

/** Wer auf das nächste geladene Modell wartet (GIF einer Animation) */
const loadWaiters = []

/**
 * Aufruf an der Schreibmarke im Editor: Das Plugin rechnet ihn getrennt, hier liegt er durchsichtig über dem Modell
 * (auch abgezogene Teile einer difference()). Ohne Adresse verschwindet er.
 */
async function setCaret(url) {
  caretUrl = url
  const id = ++caretId
  let object = null
  if (url && model) {
    try {
      const response = await fetch(url, { cache: 'no-store' })
      if (response.ok) object = styleOverlay(new ThreeMFLoader().parse(await response.arrayBuffer()), true)
    } catch {
      // ohne Hervorhebung weiter
    }
    if (id !== caretId) return
  }
  removeCaret()
  if (object && model) {
    caretOverlay = upWrap(object)
    orient(caretOverlay)
    scene.add(caretOverlay)
    applySection()
  }
  requestRender()
}

function removeCaret() {
  if (!caretOverlay) return
  scene.remove(caretOverlay)
  disposeOverlay(caretOverlay)
  caretOverlay = null
}

function disposeOverlay(object) {
  object.traverse((child) => {
    child.geometry?.dispose()
    const materials = Array.isArray(child.material) ? child.material : child.material ? [child.material] : []
    for (const material of materials) material.dispose()
  })
}

/**
 * # und %-Teile (das Plugin rechnet sie getrennt und färbt # rot, % grau): durchsichtig wie in OpenSCAD.
 * Sie zählen nicht zur Größe, zum Druckbett oder zum Messen. [caret]: der Aufruf an der Schreibmarke, in Blau.
 */
function styleOverlay(group, caret = false) {
  group.traverse((child) => {
    if (!child.isMesh) return
    const materials = Array.isArray(child.material) ? child.material : [child.material]
    child.material = materials.map((material) => {
      const highlight = material.color.r > material.color.g + 0.2
      const style = new MeshPhongMaterial({
        color: caret ? CARET_COLOR : highlight ? '#ff5a78' : '#9a9a9a',
        transparent: true,
        opacity: caret ? 0.6 : highlight ? 0.45 : 0.22,
        // Der Aufruf liegt oft deckungsgleich auf dem Modell: nach vorn ziehen, sonst flimmern die Flächen
        polygonOffset: caret,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -2,
        depthWrite: false,
        side: DoubleSide,
        flatShading: true,
      })
      style.userData.overlay = true
      material.dispose()
      return style
    })
    if (child.material.length === 1) child.material = child.material[0]
    child.renderOrder = caret ? 3 : 2
  })
  return group
}

const TEXT_FORMATS = new Set(['svg', 'obj', 'off'])

function parse(format, data, extra = {}) {
  switch (format) {
    case 'stl': {
      const geometry = new STLLoader().parse(data)
      // Farbige Binär-STL (VisCAM/Magics) bringen Farben je Dreieck mit
      return single(geometry, geometry.hasColors)
    }
    case '3mf': {
      const group = styleLoaded(new ThreeMFLoader().parse(data))
      // Mehrfarb-3MF (Slicer-Projekt oder eigener Export): Teile nach ihrem Filament einfärben
      applyFilaments(group, readFilaments(data), (color, extruder) =>
        new MeshPhongMaterial({ color, side: DoubleSide, flatShading: true, shininess: 12, name: `Filament ${extruder}` }))
      return group
    }
    case 'amf': {
      // Teile der AMF sind Objekte (Gruppen); ihre Meshes tragen den Namen des Objekts
      const group = styleLoaded(new AMFLoader().parse(data))
      group.traverse((child) => { if (child.isMesh && !child.name) child.name = child.parent?.name || '' })
      return group
    }
    case 'obj': {
      if (extra.mtlTexts?.length) return parseObjWithMaterials(data, extra.mtlTexts, extra.resourceBase)
      // Ohne .mtl: alles in der Modellfarbe, außer die Ecken bringen Farben mit (v x y z r g b)
      const group = new Group()
      new OBJLoader().parse(data).traverse((child) => {
        if (!child.isMesh) return
        child.material = Array.isArray(child.material) ? child.material.map(() => objMaterial(child)) : objMaterial(child)
        group.add(child.clone())
      })
      return group
    }
    case 'off': {
      const { geometry, hasColors } = parseOff(data, new Color(theme.model))
      return single(geometry, hasColors)
    }
    case 'svg':
      return parseSvg(data)
    case 'ply':
      return parsePly(data)
    default:
      throw new Error(`Unknown format ${format}`)
  }
}

/**
 * glTF/GLB: Szene mit Farben und Texturen (Puffer und Bilder neben der .gltf über resourceBase). PBR-Materialien werden
 * zu denselben matten Materialien wie bei den übrigen Formaten; Draco-/KTX2-Kompression ist nicht dabei.
 */
function parseGltf(data, resourceBase) {
  return new Promise((resolve, reject) => {
    new GLTFLoader().parse(data, resourceBase || '', (gltf) => {
      const group = new Group()
      group.add(gltf.scene)
      gltf.scene.traverse((child) => {
        if (!child.isMesh) return
        const convert = (material) => {
          const plain = new MeshPhongMaterial({
            color: material.color ? material.color.clone() : new Color(theme.model),
            map: material.map || null,
            vertexColors: !!material.vertexColors,
            transparent: material.transparent,
            opacity: material.opacity ?? 1,
            side: DoubleSide,
            shininess: 12,
          })
          plain.name = material.name || ''
          // Ohne eigene Farbe (glTF-Standardmaterial ist weiß): in der Modellfarbe wie STL
          if (!plain.map && !plain.vertexColors && plain.color.getHex() === 0xffffff) {
            plain.color.set(theme.model)
            plain.userData.themeColor = true
          }
          material.dispose()
          return plain
        }
        child.material = Array.isArray(child.material) ? child.material.map(convert) : convert(child.material)
        // Teile heißen wie ihr Knoten (für Messen und die Größe; eine Teile-Liste gibt es für glTF nicht)
        if (!child.name) child.name = child.parent?.name || ''
      })
      resolve(group)
    }, (error) => reject(error instanceof Error ? error : new Error(String(error?.message || error))))
  })
}

/** PLY: Netz mit Farben je Ecke, oder ohne Flächen eine Punktwolke (3D-Scanner). */
function parsePly(data) {
  const geometry = new PLYLoader().parse(data)
  const colors = geometry.hasAttribute('color')
  if (!geometry.index) {
    // Feste Größe in Pixeln, sonst verschwinden die Punkte beim Herauszoomen
    const material = new PointsMaterial({ size: 3 * (window.devicePixelRatio || 1), sizeAttenuation: false, vertexColors: colors, color: colors ? 0xffffff : theme.model })
    if (!colors) material.userData.themeColor = true
    const group = new Group()
    group.add(new Points(geometry, material))
    return group
  }
  if (!geometry.hasAttribute('normal')) geometry.computeVertexNormals()
  return single(geometry, colors)
}

/** OBJ mit MTL: Farben (Kd) und Texturen (map_Kd) aus der Materialdatei; nicht definierte Materialien in der Modellfarbe. */
function parseObjWithMaterials(data, mtlTexts, resourceBase) {
  const loader = new MTLLoader()
  loader.setResourcePath(resourceBase || '')
  const creator = loader.parse(mtlTexts.join('\n'), resourceBase || '')
  creator.preload()
  const known = new Set(Object.keys(creator.materialsInfo))
  const group = new Group()
  new OBJLoader().setMaterials(creator).parse(data).traverse((child) => {
    if (!child.isMesh) return
    const style = (material) => {
      if (!known.has(material.name)) {
        const plain = objMaterial(child)
        plain.name = material.name
        return plain
      }
      material.side = DoubleSide
      material.flatShading = true
      material.needsUpdate = true
      return material
    }
    child.material = Array.isArray(child.material) ? child.material.map(style) : style(child.material)
    group.add(child.clone())
  })
  return group
}

function single(geometry, vertexColors) {
  const material = modelMaterial()
  if (vertexColors) {
    material.vertexColors = true
    material.color.set(0xffffff)
    material.userData.themeColor = false
  }
  const group = new Group()
  group.add(new Mesh(geometry, material))
  return group
}

function objMaterial(mesh) {
  const material = modelMaterial()
  if (mesh.geometry.attributes.color) {
    material.vertexColors = true
    material.color.set(0xffffff)
    material.userData.themeColor = false
  }
  return material
}

/** Materialien aus 3MF/AMF wie die übrigen zeichnen; ohne Farbangabe in der Modellfarbe statt weiß bzw. blau. */
function styleLoaded(group) {
  group.traverse((child) => {
    if (!child.isMesh) return
    const materials = Array.isArray(child.material) ? child.material : [child.material]
    for (const material of materials) {
      material.side = DoubleSide
      material.flatShading = true
      material.shininess = 12
      if (material.name === '__DEFAULT' || material.name === '') {
        if (!material.vertexColors && !material.map) {
          material.color.set(theme.model)
          material.userData.themeColor = true
        }
      }
      material.needsUpdate = true
    }
  })
  return group
}

// --- Farbe oder einfarbig ---

/** Hat das Modell eigene Farben? Die Standardfarbe von OpenSCAD (wie die Modellfarbe) zählt nicht. */
function detectColors(object) {
  const plain = new Color(theme.model).getHex()
  let found = false
  object.traverse((child) => {
    if (!child.isMesh) return
    const materials = Array.isArray(child.material) ? child.material : [child.material]
    for (const material of materials) {
      if (material.userData.themeColor) continue
      if (material.vertexColors || material.map || material.color.getHex() !== plain) found = true
    }
  })
  return found
}

/** Farben zeigen oder alles in der Modellfarbe; die Originalfarben merkt sich jedes Material. */
function applyColorMode() {
  model?.traverse((child) => {
    if (!child.isMesh) return
    const materials = Array.isArray(child.material) ? child.material : [child.material]
    for (const material of materials) {
      if (material.userData.themeColor) continue
      const original = material.userData.original ||= {
        color: material.color.clone(),
        vertexColors: material.vertexColors,
        map: material.map,
      }
      const mono = !settings.colors
      material.color.copy(mono ? new Color(theme.model) : original.color)
      material.vertexColors = mono ? false : original.vertexColors
      material.map = mono ? null : original.map
      material.needsUpdate = true
    }
  })
  requestRender()
}

function toggleColors() {
  settings.colors = !settings.colors
  applyColorMode()
  store()
  updateToolbar()
}

/**
 * 2D-Ergebnis von OpenSCAD (SVG-Export, Pfade aus M/L/z, y gespiegelt): als Fläche auf z = 0,
 * so wie OpenSCAD 2D-Objekte selbst zeigt.
 */
function parseSvg(text) {
  const doc = new DOMParser().parseFromString(text, 'image/svg+xml')
  const path = new ShapePath()
  for (const element of doc.querySelectorAll('path')) {
    const tokens = (element.getAttribute('d') || '').match(/[MLZmlz]|-?[\d.]+(?:e[-+]?\d+)?/g) || []
    let command = null
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]
      if (/^[MLZmlz]$/.test(token)) {
        command = token.toUpperCase()
        if (command === 'Z') path.currentPath?.closePath?.()
        continue
      }
      const x = parseFloat(token)
      const y = -parseFloat(tokens[++i])
      if (command === 'M') {
        path.moveTo(x, y)
        command = 'L'
      } else {
        path.lineTo(x, y)
      }
    }
  }
  const group = new Group()
  // toShapes erkennt Löcher über die Verschachtelung (gerade/ungerade), nicht über die Drehrichtung
  const shapes = path.toShapes()
  if (shapes.length > 0) {
    const geometry = new ShapeGeometry(shapes)
    group.add(new Mesh(geometry, modelMaterial()))
  }
  return group
}

function modelMaterial() {
  const material = new MeshPhongMaterial({ color: theme.model, flatShading: true, side: DoubleSide, shininess: 12 })
  material.userData.themeColor = true
  return material
}

function setModel(object, keepCamera) {
  clearModel()
  modelVersion++
  model = upWrap(object)
  // Eigene Materialien je Teil: Hervorheben trifft nur das gewählte Teil, nicht alle mit demselben Material
  model.traverse((child) => {
    if (!child.isMesh) return
    child.material = Array.isArray(child.material) ? child.material.map((m) => m.clone()) : child.material.clone()
  })
  orient(model)
  if (hiddenParts.size) model.traverse((child) => { if (child.isMesh) child.visible = !hiddenParts.has(child.name) })
  scene.add(model)
  assignPalette()
  bounds = new Box3().setFromObject(model)
  hasModel = !bounds.isEmpty()
  modelHasColors = detectColors(model)
  applyColorMode()
  updateToolbar()
  $('empty').hidden = true
  updateGrid()
  updateBed()
  if (settings.edges) buildEdges()
  updateInfo()
  clearMeasure()
  clearFaceText()
  buildDimensions()
  updateSectionRange()
  applySection()
  if (!keepCamera) fit('iso', false)
  updateOrthoFrustum()
  if (pendingSelect && partNames().includes(pendingSelect)) { selectedPart = pendingSelect; pendingSelect = null }
  if (selectedPart && !partNames().includes(selectedPart)) selectedPart = null
  renderParts()
  renderTransform()
  applyHighlight()
  refreshPrintCheck()
  requestRender()
}

function clearModel() {
  removeCaps()
  removePrintOverlay()
  if (print.on && print.result) { print.result = null; renderPrintPanel() }
  caretId++
  removeCaret()
  if (overlay) {
    scene.remove(overlay)
    disposeOverlay(overlay)
    overlay = null
  }
  if (edges) {
    scene.remove(edges)
    edges.traverse((child) => child.geometry?.dispose())
    edges = null
  }
  if (!model) return
  scene.remove(model)
  model.traverse((child) => {
    child.geometry?.dispose()
    const materials = Array.isArray(child.material) ? child.material : child.material ? [child.material] : []
    for (const material of materials) {
      material.map?.dispose()
      material.userData.original?.map?.dispose()
      material.dispose()
    }
  })
  model = null
  modelHasColors = false
}

function triangleCount(object) {
  let count = 0
  object.traverse((child) => {
    if (!child.isMesh) return
    const geometry = child.geometry
    count += (geometry.index ? geometry.index.count : geometry.attributes.position.count) / 3
  })
  return Math.round(count)
}

function updateInfo() {
  const info = $('info')
  if (!hasModel) {
    info.hidden = true
    return
  }
  const size = bounds.getSize(new Vector3())
  const number = (value) => value.toLocaleString(init.locale || undefined, { maximumFractionDigits: 2 })
  const triangles = triangleCount(model)
  let points = 0
  if (triangles === 0) model.traverse((child) => { if (child.isPoints) points += child.geometry.attributes.position.count })
  const sizeText = size.z < 1e-9 ? `${number(size.x)} × ${number(size.y)}` : `${number(size.x)} × ${number(size.y)} × ${number(size.z)}`
  info.textContent = points
    ? `${sizeText} mm · ${points.toLocaleString(init.locale || undefined)} ${labels.points || 'points'}`
    : `${sizeText} mm · ${triangles.toLocaleString(init.locale || undefined)} ${labels.triangles || 'triangles'}`
  const problem = bedProblem()
  if (problem) {
    const warning = document.createElement('span')
    warning.className = 'bed-warning'
    warning.textContent = ` · ${problem}`
    info.appendChild(warning)
  }
  info.hidden = false
}

// --- Raster auf z = 0 (wie Druckbett), Größe passend zum Modell ---

function updateGrid() {
  if (grid) {
    scene.remove(grid)
    grid.geometry.dispose()
    grid.material.dispose()
    grid = null
  }
  if (!settings.grid) return requestRender()
  let extent = 100
  if (hasModel) {
    const box = bounds
    extent = Math.max(Math.abs(box.min.x), Math.abs(box.max.x), Math.abs(box.min.y), Math.abs(box.max.y), 10) * 2.4
  }
  if (bedShown()) {
    const area = bedArea()
    extent = Math.max(extent, Math.abs(area.min.x) * 2, Math.abs(area.max.x) * 2, Math.abs(area.min.y) * 2, Math.abs(area.max.y) * 2)
  }
  const step = niceStep(extent / 20)
  const size = Math.ceil(extent / step / 2) * 2 * step
  grid = new GridHelper(size, Math.round(size / step), theme.gridMajor, theme.grid)
  grid.rotation.x = Math.PI / 2
  // Knapp unter z = 0, damit Flächen auf dem Raster nicht flimmern
  grid.position.z = hasModel && bounds.min.z >= -1e-6 ? -0.001 * size : 0
  grid.material.transparent = true
  grid.material.opacity = 0.7
  grid.material.depthWrite = false
  grid.renderOrder = -1
  scene.add(grid)
  requestRender()
}

function niceStep(raw) {
  const exponent = Math.floor(Math.log10(Math.max(raw, 0.001)))
  const base = 10 ** exponent
  const fraction = raw / base
  return (fraction < 1.5 ? 1 : fraction < 3.5 ? 2 : fraction < 7.5 ? 5 : 10) * base
}

// --- Kanten ---

function buildEdges() {
  if (!model) return
  edges = new Group()
  const material = new LineBasicMaterial({ color: theme.edges, transparent: true, opacity: theme.dark ? 0.55 : 0.45 })
  if (section.on) material.clippingPlanes = [clipPlane]
  model.updateMatrixWorld(true)
  model.traverse((child) => {
    if (!child.isMesh) return
    const lines = new LineSegments(new EdgesGeometry(child.geometry, 25), material)
    lines.matrixAutoUpdate = false
    lines.matrix.copy(child.matrixWorld)
    edges.add(lines)
  })
  scene.add(edges)
}

function rebuildEdges() {
  if (edges) {
    scene.remove(edges)
    edges.traverse((child) => child.geometry?.dispose())
    edges = null
  }
  if (settings.edges) buildEdges()
  requestRender()
}

function toggleEdges() {
  settings.edges = !settings.edges
  rebuildEdges()
  store()
  updateToolbar()
}

// --- Kamera ---

const directions = {
  iso: new Vector3(0.346, -0.742, 0.574),
  top: new Vector3(0, -0.0001, 1),
  bottom: new Vector3(0, -0.0001, -1),
  front: new Vector3(0, -1, 0),
  right: new Vector3(1, 0, 0),
  back: new Vector3(0, 1, 0),
  left: new Vector3(-1, 0, 0),
  // Nicht im Menü: schräg von unten (Überhänge und Auflage der Druckprüfung, Screenshots)
  below: new Vector3(0.6, 0.65, -0.45),
}

function fit(direction, animate = true) {
  // Mit eingeblendeten Maßen auch diese ins Bild
  const box = hasModel ? bounds.clone() : null
  if (box && dimensions) box.expandByObject(dimensions)
  const sphere = box ? box.getBoundingSphere(new Sphere()) : new Sphere(new Vector3(), 50)
  const radius = Math.max(sphere.radius, 0.5)
  // Der engere der beiden Blickwinkel entscheidet (hohe, schmale Vorschau neben dem Editor)
  const vertical = (perspective.fov * Math.PI) / 360
  const horizontal = Math.atan(Math.tan(vertical) * perspective.aspect)
  const distance = (radius / Math.sin(Math.min(vertical, horizontal))) * 1.08
  const dir = (direction ? directions[direction] : camera.position.clone().sub(controls.target)).clone().normalize()
  const target = sphere.center.clone()
  const position = target.clone().add(dir.multiplyScalar(distance))
  perspective.near = Math.max(radius / 500, 0.01)
  perspective.far = Math.max(radius * 200, 1000)
  perspective.updateProjectionMatrix()
  moveCamera(position, target, animate)
}

let animation = null
function moveCamera(position, target, animate) {
  if (animation) cancelAnimationFrame(animation.frame)
  const zoomFrom = orthographic.zoom
  if (!animate) {
    for (const cam of [perspective, orthographic]) cam.position.copy(position)
    orthographic.zoom = 1
    orthographic.updateProjectionMatrix()
    controls.target.copy(target)
    controls.update()
    updateOrthoFrustum()
    requestRender()
    return
  }
  const fromTarget = controls.target.clone()
  const fromOffset = camera.position.clone().sub(fromTarget)
  const toOffset = position.clone().sub(target)
  const fromLength = fromOffset.length()
  const toLength = toOffset.length()
  fromOffset.normalize()
  toOffset.normalize()
  const start = performance.now()
  const duration = 260
  const step = (now) => {
    const t = Math.min(1, (now - start) / duration)
    const ease = 1 - (1 - t) ** 3
    const offset = fromOffset.clone().lerp(toOffset, ease)
    if (offset.lengthSq() < 1e-8) offset.copy(toOffset)
    offset.normalize().multiplyScalar(fromLength + (toLength - fromLength) * ease)
    controls.target.copy(fromTarget).lerp(target, ease)
    for (const cam of [perspective, orthographic]) cam.position.copy(controls.target).add(offset)
    orthographic.zoom = zoomFrom + (1 - zoomFrom) * ease
    orthographic.updateProjectionMatrix()
    controls.update()
    updateOrthoFrustum()
    requestRender()
    if (t < 1) animation = { frame: requestAnimationFrame(step) }
    else animation = null
  }
  animation = { frame: requestAnimationFrame(step) }
}

function toggleOrtho() {
  settings.ortho = !settings.ortho
  const offset = camera.position.clone().sub(controls.target)
  if (settings.ortho) {
    orthographic.position.copy(perspective.position)
    orthographic.zoom = 1
    camera = orthographic
    updateOrthoFrustum()
  } else {
    // Im Ortho-Modus zoomt OrbitControls über camera.zoom - beim Zurückwechseln in den Abstand umrechnen
    perspective.position.copy(controls.target).add(offset.multiplyScalar(1 / orthographic.zoom))
    camera = perspective
  }
  camera.add(headlight, headlight.target)
  controls.object = camera
  controls.update()
  store()
  updateToolbar()
  requestRender()
}

// --- Werkzeugleiste ---

const icons = {
  fit: '<path d="M2.5 6V3.5a1 1 0 0 1 1-1H6M10 2.5h2.5a1 1 0 0 1 1 1V6M13.5 10v2.5a1 1 0 0 1-1 1H10M6 13.5H3.5a1 1 0 0 1-1-1V10"/><rect x="5.5" y="5.5" width="5" height="5" rx="0.5"/>',
  iso: '<path d="M8 1.8 13.5 5v6.2L8 14.3 2.5 11.2V5z"/><path d="M2.5 5 8 8.2 13.5 5M8 8.2v6.1"/>',
  top: '<path d="M8 1.8 13.5 5v6.2L8 14.3 2.5 11.2V5z" opacity=".45"/><path d="M8 1.8 13.5 5 8 8.2 2.5 5z" fill="currentColor" fill-opacity=".35"/>',
  front: '<path d="M8 1.8 13.5 5v6.2L8 14.3 2.5 11.2V5z" opacity=".45"/><path d="M2.5 5 8 8.2v6.1l-5.5-3.1z" fill="currentColor" fill-opacity=".35"/>',
  right: '<path d="M8 1.8 13.5 5v6.2L8 14.3 2.5 11.2V5z" opacity=".45"/><path d="M13.5 5 8 8.2v6.1l5.5-3.1z" fill="currentColor" fill-opacity=".35"/>',
  bottom: '<path d="M8 1.8 13.5 5v6.2L8 14.3 2.5 11.2V5z" opacity=".45"/><path d="M2.5 11.2 8 8.1l5.5 3.1L8 14.3z" fill="currentColor" fill-opacity=".35"/>',
  left: '<path d="M8 1.8 13.5 5v6.2L8 14.3 2.5 11.2V5z" opacity=".45"/><path d="M2.5 5 8 1.8v6.4l-5.5 3z" fill="currentColor" fill-opacity=".35"/>',
  back: '<path d="M8 1.8 13.5 5v6.2L8 14.3 2.5 11.2V5z" opacity=".45"/><path d="M8 1.8 13.5 5v6.2L8 8.2z" fill="currentColor" fill-opacity=".35"/>',
  edges: '<path d="M8 1.8 13.5 5v6.2L8 14.3 2.5 11.2V5z"/><path d="M2.5 5 8 8.2 13.5 5M8 8.2v6.1"/><circle cx="8" cy="8.2" r="1.2" fill="currentColor"/><circle cx="2.5" cy="5" r="1.2" fill="currentColor"/><circle cx="13.5" cy="5" r="1.2" fill="currentColor"/>',
  ortho: '<path d="M3 4.5h10M3 11.5h10M4.5 4.5v7M11.5 4.5v7"/>',
  grid: '<path d="M2.5 2.5h11v11h-11zM2.5 6.2h11M2.5 9.8h11M6.2 2.5v11M9.8 2.5v11"/>',
  render: '<path d="M13 8a5 5 0 1 1-1.5-3.6"/><path d="M13.2 2.5v2.8h-2.8"/>',
  stop: '<rect x="4" y="4" width="8" height="8" rx="1" fill="currentColor" fill-opacity=".35"/>',
  customizer: '<path d="M2.5 4h1M6.5 4h7M2.5 8h6.25M11.75 8h1.75M2.5 12h2.75M8.25 12h5.25"/><circle cx="5" cy="4" r="1.5"/><circle cx="10.25" cy="8" r="1.5"/><circle cx="6.75" cy="12" r="1.5"/>',
  bed: '<path d="M1.5 10.5 5 6.5h9.5L11 10.5z"/><path d="M1.5 10.5v1.5H11v-1.5M11 12l3.5-4V6.5"/>',
  transform: '<path d="M8 1.5v13M1.5 8h13M8 1.5 6.3 3.2M8 1.5l1.7 1.7M8 14.5l-1.7-1.7M8 14.5l1.7-1.7M1.5 8l1.7-1.7M1.5 8l1.7 1.7M14.5 8l-1.7-1.7M14.5 8l-1.7 1.7"/>',
  parts: '<path d="M8 2a6 6 0 1 0 0 12c.9 0 1.3-.6 1.3-1.2 0-.8-.6-1-.6-1.8 0-.7.5-1.2 1.3-1.2h1.4A2.6 2.6 0 0 0 14 7.2C14 4.3 11.3 2 8 2z"/><circle cx="5" cy="7.5" r="1" fill="currentColor"/><circle cx="7.2" cy="4.8" r="1" fill="currentColor"/><circle cx="10.4" cy="5.4" r="1" fill="currentColor"/>',
  upZ: '<path d="M8 13.5V3M5.5 5.5 8 3l2.5 2.5"/><path d="M8 13.5 3 11M8 13.5l5-2.5" opacity=".45"/><text x="11.2" y="6.8" font-size="6.5" font-family="sans-serif" font-weight="600" fill="currentColor" stroke="none">Z</text>',
  upY: '<path d="M8 13.5V3M5.5 5.5 8 3l2.5 2.5"/><path d="M8 13.5 3 11M8 13.5l5-2.5" opacity=".45"/><text x="11.2" y="6.8" font-size="6.5" font-family="sans-serif" font-weight="600" fill="currentColor" stroke="none">Y</text>',
  upX: '<path d="M8 13.5V3M5.5 5.5 8 3l2.5 2.5"/><path d="M8 13.5 3 11M8 13.5l5-2.5" opacity=".45"/><text x="11.2" y="6.8" font-size="6.5" font-family="sans-serif" font-weight="600" fill="currentColor" stroke="none">X</text>',
  measure: '<path d="M2 11.5 11.5 2l2.5 2.5L4.5 14z"/><path d="M5 8.5l1.2 1.2M7 6.5l1.7 1.7M9 4.5l1.2 1.2"/>',
  measureAngle: '<path d="M13.5 13H2.5L11 3.5"/><path d="M8 13a5.5 5.5 0 0 0-1.6-3.9"/>',
  measureDiameter: '<circle cx="8" cy="8" r="5"/><path d="M3 13 13 3"/>',
  measureArea: '<path d="M2.5 4.5 8 2l5.5 2.5v7L8 14l-5.5-2.5z"/><path d="M2.5 4.5 8 7l5.5-2.5M8 7v7"/><path d="M4 8.2l2.5 1.1M4 10.4l2.5 1.1" opacity=".7"/>',
  measureHole: '<ellipse cx="8" cy="5" rx="5" ry="2"/><path d="M3 5v6c0 1.1 2.2 2 5 2s5-.9 5-2V5"/><path d="M8 5h5" />',
  section: '<path d="M8 1.8 13.5 5v6.2L8 14.3 2.5 11.2V5z" opacity=".45"/><path d="M1 8.5h14" /><path d="M2.5 8.5 8 11.6l5.5-3.1L8 5.4z" fill="currentColor" fill-opacity=".35"/>',
  display: '<path d="M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8s-2.4 4.5-6.5 4.5S1.5 8 1.5 8z"/><circle cx="8" cy="8" r="2"/>',
  more: '<path d="M4 4.5 7.5 8 4 11.5M8.5 4.5 12 8l-3.5 3.5"/>',
  image: '<path d="M2 5.5a1 1 0 0 1 1-1h2l1-1.5h4l1 1.5h2a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1z"/><circle cx="8" cy="8.5" r="2.4"/>',
  print: '<path d="M5.5 2h5v2.5l-1.5 2h-2l-1.5-2z"/><path d="M8 6.5v1.5"/><path d="M2 13.5h12M3.5 11h9" />',
  dimensions: '<path d="M2 13.5h12M2 12v3M14 12v3M2.5 2.5v8M1 2.5h3M1 10.5h3"/><rect x="6" y="3" width="6.5" height="6.5" rx=".5" opacity=".6"/>',
  pin: '<path d="M6 2h4l-.6 4 2.1 2.2H4.5L6.6 6z"/><path d="M8 8.2V14"/>',
  trash: '<path d="M2.5 4.5h11M6.5 4.5V2.8h3v1.7M4 4.5l.7 8.7h6.6l.7-8.7M6.8 7v4M9.2 7v4"/>',
  unpin: '<path d="M6 2h4l-.6 4 2.1 2.2H4.5L6.6 6z"/><path d="M8 8.2V14M2.5 2.5l11 11"/>',
  faceText: '<path d="M1.5 12.5l3-9h10l-3 9z"/><path d="M6.6 6h5M9.1 6l-1.4 4.2"/>',
  turntable: '<ellipse cx="8" cy="11" rx="6" ry="2.2"/><path d="M8 2.5v6M5.5 5h5"/><path d="M12.6 9.2l1.4 1.8-2 .6"/>',
  film: '<rect x="2" y="3" width="12" height="10" rx="1"/><path d="M5 3v10M11 3v10M2 6h3M2 10h3M11 6h3M11 10h3"/>',
  colors: '<circle cx="5.9" cy="6" r="3.4"/><circle cx="10.1" cy="6" r="3.4"/><circle cx="8" cy="9.8" r="3.4"/>',
}

// Knöpfe, die das Plugin nur in der Vorschau von .scad-Dateien zeigt (setTools)
let tools = null

// Einträge der Leiste. `toggle`: an/aus (isOn), `enabled`: sonst ausgegraut. Gruppen (`items`) öffnen beim
// Darüberfahren ein Menü. `keep`: Rang beim Platzmangel - kleinere Werte wandern zuerst ins »-Menü.
const viewItems = [
  { name: 'iso', action: () => fit('iso') },
  { name: 'top', action: () => fit('top') },
  { name: 'bottom', action: () => fit('bottom') },
  { name: 'front', action: () => fit('front') },
  { name: 'right', action: () => fit('right') },
  { name: 'left', action: () => fit('left') },
  { name: 'back', action: () => fit('back') },
]
// --- Achse oben je Datei (OBJ aus Blender, SweetHome3D o. Ä. haben Y oben; Viewer, Druckbett und Ansichten denken in Z) ---

let currentFileKey = null
let upAxis = 'z'

/** Die IDE merkt sich die Wahl je Datei (IDE-Einstellung, übersteht jeden Neustart - anders als localStorage). */
function storeUp() {
  if (currentFileKey) host.send({ type: 'up', value: upAxis })
}

/** Eigene Hülle um das Geladene: Die Drehung überschreibt so keine Drehung, die ein Loader am Objekt gesetzt hat. */
function upWrap(object) {
  if (object.userData.upWrapper) return object
  const wrapper = new Group()
  wrapper.userData.upWrapper = true
  wrapper.add(object)
  return wrapper
}

/** Modell so drehen, dass die gewählte Achse nach oben (Z der Szene) zeigt. */
function orient(object) {
  // Y oben: +90° um X (Y → Z, +Z zeigt dann nach vorn zu -Y); X oben: -90° um Y (X → Z)
  object.rotation.set(upAxis === 'y' ? Math.PI / 2 : 0, upAxis === 'x' ? -Math.PI / 2 : 0, 0)
  object.updateMatrixWorld(true)
}

function setUp(axis) {
  if (upAxis === axis) return
  upAxis = axis
  modelVersion++
  storeUp()
  if (!model) { updateToolbar(); return }
  // Wie ein neues Modell: Größe, Raster, Druckbett, Kanten, Schnitt und Kamera neu
  const object = model
  const keepOverlay = overlay
  scene.remove(object)
  orient(object)
  if (keepOverlay) orient(keepOverlay)
  if (caretOverlay) orient(caretOverlay)
  removeCaps()
  if (edges) { scene.remove(edges); edges.traverse((c) => c.geometry?.dispose()); edges = null }
  scene.add(object)
  bounds = new Box3().setFromObject(model)
  hasModel = !bounds.isEmpty()
  updateGrid()
  updateBed()
  if (settings.edges) buildEdges()
  updateInfo()
  clearMeasure()
  clearFaceText()
  clearKept()
  buildDimensions()
  updateSectionRange()
  applySection()
  fit('iso', false)
  updateOrthoFrustum()
  updateToolbar()
  refreshPrintCheck()
  requestRender()
}

// Bild der Ansicht als PNG, Drehung um das Modell oder die $t-Animation als GIF
const imageItems = [
  { name: 'imagePng', icon: 'image', action: () => host.send({ type: 'image', data: snapshot() }), enabled: () => hasModel },
  { name: 'gifTurntable', icon: 'turntable', action: () => recordTurntable(), enabled: () => hasModel && !recording },
  { name: 'gifAnimation', icon: 'film', action: () => recordAnimation(), enabled: () => hasModel && !!timeAnimation && !recording },
]

// Messen: Abstand (zwei Punkte), Winkel (drei Punkte, der zweite ist der Scheitel), Durchmesser (drei Punkte auf dem Kreis)
const measureItems = [
  { name: 'measureDistance', icon: 'measure', action: () => setMeasureMode('distance'), isOn: () => measure.on && measure.mode === 'distance' },
  { name: 'measureAngle', action: () => setMeasureMode('angle'), isOn: () => measure.on && measure.mode === 'angle' },
  { name: 'measureDiameter', action: () => setMeasureMode('diameter'), isOn: () => measure.on && measure.mode === 'diameter' },
  { name: 'measureHole', action: () => setMeasureMode('hole'), isOn: () => measure.on && measure.mode === 'hole' },
  { name: 'measureArea', action: () => setMeasureMode('area'), isOn: () => measure.on && measure.mode === 'area' },
  // Ergebnis stehen lassen (auch im Bild der Ansicht), dann weiter messen
  { name: 'measureKeep', icon: 'pin', action: () => keepMeasure(), enabled: () => !!measure.keepText },
  { name: 'measureClearKept', icon: 'unpin', action: () => clearKept(), enabled: () => kept.children.length > 0 },
]

const upItems = [
  { name: 'upZ', icon: 'upZ', action: () => setUp('z'), isOn: () => upAxis === 'z' },
  { name: 'upY', icon: 'upY', action: () => setUp('y'), isOn: () => upAxis === 'y' },
  { name: 'upX', icon: 'upX', action: () => setUp('x'), isOn: () => upAxis === 'x' },
]

const displayItems = [
  { name: 'colors', action: toggleColors, isOn: () => settings.colors, enabled: () => modelHasColors },
  { name: 'edges', action: toggleEdges, isOn: () => settings.edges },
  { name: 'ortho', action: toggleOrtho, isOn: () => settings.ortho },
  { name: 'grid', action: () => { settings.grid = !settings.grid; store(); updateGrid(); updateToolbar() }, isOn: () => settings.grid },
  { name: 'dimensions', action: () => setDimensions(!settings.dimensions), isOn: () => settings.dimensions, enabled: () => hasModel },
  { name: 'bed', action: toggleBed, isOn: () => settings.bed, enabled: () => !!bed?.enabled },
]

function toolbarEntries() {
  return [
    { name: 'fit', action: () => fit(null), keep: 9 },
    { name: 'views', icon: 'iso', items: viewItems, keep: 8 },
    { name: 'display', items: displayItems, keep: 4 },
    { name: 'up', icon: () => `up${upAxis.toUpperCase()}`, items: upItems, keep: 3.5 },
    'sep',
    // Beim Abspielen kommt alle paar Millisekunden ein neues Modell - Messpunkte hielten nicht
    { name: 'measure', icon: () => measure.on ? MEASURE_ICONS[measure.mode] : 'measure', items: measureItems, isOn: () => measure.on,
      enabled: () => hasModel && !timeAnimation?.playing,
      disabledTip: () => timeAnimation?.playing ? 'tool.measure.playing' : null, keep: 3 },
    ...(palette ? [
      ...(palette.parts !== false ? [{ name: 'parts', action: toggleParts, isOn: () => settings.parts, keep: 5 }] : []),
      { name: 'transform', action: toggleTransform, isOn: () => transformOpen, enabled: () => hasModel, keep: 4.5 },
    ] : []),
    { name: 'section', action: toggleSection, isOn: () => section.on, enabled: () => hasModel, keep: 2 },
    ...(faceText.enabled ? [{ name: 'faceText', action: () => setFaceText(!faceText.on), isOn: () => faceText.on, enabled: () => hasModel && !modelIsFlat(), keep: 2.2 }] : []),
    { name: 'print', action: togglePrint, isOn: () => print.on, enabled: () => hasModel && !modelIsFlat(), keep: 2.5 },
    { name: 'image', items: imageItems, enabled: () => hasModel && !recording, keep: 0 },
    ...(tools ? [
      'sep',
      { name: 'render', action: () => host.send({ type: 'action', action: 'render' }), keep: 7 },
      { name: 'customizer', action: () => host.send({ type: 'action', action: 'customizer' }),
        isOn: () => tools.customizer, enabled: () => tools.customizerEnabled, keep: 1 },
    ] : []),
  ]
}

let entries = []
let overflow = new Set()   // Namen der Einträge im »-Menü

const svg = (icon) =>
  `<svg data-icon="${icon}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" stroke-linecap="round">${icons[icon] || ''}</svg>`

const label = (name) => labels[`tool.${name}`] || name

function isEnabled(entry) {
  return !entry.enabled || entry.enabled()
}

function iconOf(entry) {
  if (entry.name === 'render' && tools?.rendering) return 'stop'
  if (typeof entry.icon === 'function') return entry.icon()
  return entry.icon || entry.name
}

function buildToolbar() {
  entries = toolbarEntries()
  layoutToolbar()
}

/** Leiste aufbauen; passt sie nicht in die Breite, wandern Einträge mit kleinem `keep` ins »-Menü. */
function layoutToolbar() {
  closeMenu()
  overflow = new Set()
  renderBar()
  const bar = $('toolbar')
  const available = Math.max(view.clientWidth - 16, 120)
  const ranked = entries.filter((e) => e !== 'sep').sort((a, b) => a.keep - b.keep)
  for (const entry of ranked) {
    if (bar.offsetWidth <= available) break
    overflow.add(entry.name)
    renderBar()
  }
}

function renderBar() {
  const bar = $('toolbar')
  bar.textContent = ''
  let lastWasSep = true
  for (const entry of entries) {
    if (entry === 'sep') {
      if (!lastWasSep) bar.appendChild(Object.assign(document.createElement('span'), { className: 'sep' }))
      lastWasSep = true
      continue
    }
    if (overflow.has(entry.name)) continue
    bar.appendChild(toolButton(entry))
    lastWasSep = false
  }
  if (bar.lastChild?.className === 'sep') bar.lastChild.remove()
  if (overflow.size > 0) {
    bar.appendChild(toolButton({ name: 'more', items: () => entries.filter((e) => e !== 'sep' && overflow.has(e.name)) }))
  }
  updateToolbar()
}

function toolButton(entry) {
  const button = document.createElement('button')
  button.type = 'button'
  button.dataset.name = entry.name
  button.dataset.tip = label(entry.name)
  button.innerHTML = svg(iconOf(entry))
  if (entry.items) {
    // Nur Darüberfahren öffnet (trackHover), ein Klick tut nichts
    button.classList.add('group')
    button.menuEntry = entry
  } else {
    button.addEventListener('click', () => { closeMenu(); entry.action() })
  }
  return button
}

function updateToolbar() {
  for (const entry of entries) {
    if (entry === 'sep') continue
    const button = document.querySelector(`.toolbar button[data-name="${entry.name}"]`)
    if (!button) continue
    // Nicht verfügbar (z. B. Farben bei einer STL): Knopf bleibt an seinem Platz, nur ausgegraut
    const enabled = isEnabled(entry)
    button.disabled = !enabled
    button.classList.toggle('on', enabled && !!entry.isOn?.())
    button.dataset.tip = entry.name === 'render' && tools?.rendering ? label('stop')
      : enabled ? label(entry.name) : labels[entry.disabledTip?.() || `tool.${entry.name}.none`] || label(entry.name)
    const icon = iconOf(entry)
    if (button.firstElementChild?.dataset.icon !== icon) button.innerHTML = svg(icon)
  }
  // Nur neu aufbauen, wenn sich etwas geändert hat: Beim Abspielen einer Animation kommt jedes Bild hier vorbei, ein
  // ständig ersetztes Menü verschluckt sonst Klicks (Element zwischen Drücken und Loslassen ausgetauscht)
  if (openMenu && menuSignature(openMenu) !== openMenu.signature) fillMenu(openMenu)
}

function menuSignature(menu) {
  const items = typeof menu.entry.items === 'function' ? menu.entry.items() : menu.entry.items
  const flat = items.flatMap((item) => item.items ? [item, ...item.items] : [item])
  return flat.map((item) => `${item.name}:${isEnabled(item)}:${!!item.isOn?.()}:${iconOf(item)}`).join('|')
}

// --- Menüs der Gruppen (Darüberfahren öffnet, Wegfahren schließt nach kurzer Pause) ---
// Ausgewertet wird bei jeder Mausbewegung, was unter dem Zeiger liegt - nicht pointerenter/-leave der Knöpfe: Im
// eingebetteten Browser der IDE kommen diese bei benachbarten Knöpfen teils vertauscht an, dann blieb das alte Menü
// offen und beim Zurückfahren öffnete sich das des Nachbarn.

let openMenu = null   // { button, entry, element }
let closeTimer = null
let hoverTimer = null
let hoverButton = null // Knopf, dessen Menü gleich aufgeht

function cancelHover() {
  clearTimeout(hoverTimer)
  hoverTimer = null
  hoverButton = null
}

function cancelClose() {
  clearTimeout(closeTimer)
  closeTimer = null
}

function trackHover(target) {
  if (openMenu?.element.contains(target)) {
    cancelHover()
    cancelClose()
    return
  }
  const button = target?.closest?.('.toolbar button.group')
  if (button && !button.disabled) {
    cancelClose()
    if (openMenu?.button === button) { cancelHover(); return }
    if (hoverButton === button) return
    cancelHover()
    hoverButton = button
    hoverTimer = setTimeout(() => { hoverButton = null; showMenu(button, button.menuEntry) }, openMenu ? 0 : 120)
    return
  }
  cancelHover()
  if (openMenu && closeTimer === null) closeTimer = setTimeout(closeMenu, 250)
}

document.addEventListener('pointermove', (event) => trackHover(event.target), { passive: true })
document.documentElement.addEventListener('pointerleave', () => trackHover(null))

function showMenu(button, entry) {
  closeMenu()
  const element = document.createElement('div')
  element.className = 'menu'
  document.body.appendChild(element)
  openMenu = { button, entry, element }
  button.classList.add('open')
  hideTip()
  fillMenu(openMenu)
  const rect = button.getBoundingClientRect()
  const width = element.offsetWidth
  element.style.top = `${rect.bottom + 4}px`
  element.style.left = `${Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8))}px`
}

function fillMenu(menu) {
  menu.signature = menuSignature(menu)
  const items = typeof menu.entry.items === 'function' ? menu.entry.items() : menu.entry.items
  menu.element.textContent = ''
  // Überschrift statt Tooltip: Name der Gruppe (im »-Menü haben die Gruppen eigene Überschriften)
  if (menu.entry.name !== 'more') {
    const title = document.createElement('div')
    title.className = 'menu-heading'
    title.textContent = label(menu.entry.name)
    menu.element.appendChild(title)
  }
  items.forEach((item, index) => {
    if (item.items) {
      // Gruppe im »-Menü: Überschrift und ihre Einträge
      const heading = document.createElement('div')
      heading.className = 'menu-heading'
      if (index > 0) heading.classList.add('gap')
      heading.textContent = label(item.name)
      menu.element.appendChild(heading)
      for (const child of item.items) menu.element.appendChild(menuRow(child))
    } else {
      menu.element.appendChild(menuRow(item))
    }
  })
}

function menuRow(item) {
  const row = document.createElement('button')
  row.type = 'button'
  row.className = 'menu-item'
  const enabled = isEnabled(item)
  row.disabled = !enabled
  const check = item.isOn ? `<span class="check">${enabled && item.isOn() ? '✓' : ''}</span>` : '<span class="check"></span>'
  row.innerHTML = `${check}${svg(iconOf(item))}<span class="text"></span>`
  row.querySelector('.text').textContent = enabled ? label(item.name) : labels[item.disabledTip?.() || `tool.${item.name}.none`] || label(item.name)
  row.addEventListener('click', () => {
    item.action()
    // Menü bleibt offen: mehrere Ansichten oder Umschalter nacheinander; zu geht es beim Wegfahren, Esc oder Klick daneben
    updateToolbar()
  })
  return row
}

function closeMenu() {
  cancelClose()
  cancelHover()
  if (!openMenu) return
  openMenu.element.remove()
  openMenu.button.classList.remove('open')
  openMenu = null
}

document.addEventListener('pointerdown', (event) => {
  if (openMenu && !openMenu.element.contains(event.target) && !openMenu.button.contains(event.target)) closeMenu()
})
document.addEventListener('keydown', (event) => { if (event.key === 'Escape') closeMenu() })
new ResizeObserver(() => { if (entries.length) layoutToolbar() }).observe(view)

// --- Tooltips: Der eingebettete Browser der IDE zeigt `title` nicht an, deshalb eigene (data-tip) ---

const tooltip = Object.assign(document.createElement('div'), { className: 'tooltip', hidden: true })
document.body.appendChild(tooltip)
let tipTimer = null
let tipTarget = null

document.addEventListener('pointerover', (event) => {
  const target = event.target.closest?.('[data-tip]')
  if (target === tipTarget) return
  hideTip()
  if (!target) return
  tipTarget = target
  // Gruppen öffnen beim Darüberfahren ihr Menü (mit Überschrift) - ein Tooltip davor würde nur kurz aufblitzen
  if (target.classList.contains('group')) return
  // Kurz warten wie bei IDE-Tooltips; ist schon einer zu sehen, sofort wechseln
  tipTimer = setTimeout(() => showTip(target), tooltip.dataset.recent ? 0 : 450)
})
document.addEventListener('pointerdown', hideTip, true)

function showTip(target) {
  // Über einer Gruppe mit offenem Menü stört der Tooltip
  if (!target.isConnected || !target.dataset.tip || openMenu?.button === target) return
  tooltip.textContent = target.dataset.tip
  tooltip.hidden = false
  const rect = target.getBoundingClientRect()
  const width = tooltip.offsetWidth
  tooltip.style.left = `${Math.max(4, Math.min(rect.left + rect.width / 2 - width / 2, window.innerWidth - width - 4))}px`
  tooltip.style.top = `${rect.bottom + 6}px`
  tooltip.dataset.recent = '1'
}

function hideTip() {
  clearTimeout(tipTimer)
  tipTarget = null
  if (!tooltip.hidden) {
    tooltip.hidden = true
    setTimeout(() => { if (tooltip.hidden) delete tooltip.dataset.recent }, 400)
  }
}

/** Knöpfe der Vorschau ein- bzw. umschalten (siehe ModelViewer.setTools). */
function setTools(next) {
  const first = !tools
  tools = next
  if (first) buildToolbar()
  else updateToolbar()
}

// Werkzeugleiste blendet sich ein, sobald die Maus in die Nähe kommt.
document.addEventListener('pointermove', (event) => {
  const bar = $('toolbar').getBoundingClientRect()
  const near = event.clientX > bar.left - 60 && event.clientY < bar.bottom + 60
  $('toolbar').classList.toggle('near', near)
}, { passive: true })


// --- Druckbett (Größe aus den Einstellungen der IDE) ---

let bed = init.bed || null   // { enabled, width, depth, height, center }
let bedObject = null

function bedShown() {
  return !!bed?.enabled && settings.bed
}

/**
 * Fläche des Betts. Mitte: Der Slicer legt das Modell selbst aufs Bett und mittig hin - das Bett liegt deshalb unter
 * dem tiefsten Punkt, mittig unter dem Modell. Ecke vorne links: Position bleibt, das Bett liegt ab dem Ursprung auf z = 0.
 */
function bedArea() {
  let min = new Vector3(0, 0, 0)
  if (bed.center) {
    const base = hasModel && bounds ? new Vector3((bounds.min.x + bounds.max.x) / 2, (bounds.min.y + bounds.max.y) / 2, bounds.min.z) : new Vector3()
    min = base.sub(new Vector3(bed.width / 2, bed.depth / 2, 0))
  }
  return new Box3(min, min.clone().add(new Vector3(bed.width, bed.depth, bed.height)))
}

/** Passt das Modell nicht aufs Bett, ein kurzer Satz dazu; sonst null. */
function bedProblem() {
  if (!bedShown() || !hasModel) return null
  const size = bounds.getSize(new Vector3())
  const eps = 1e-6
  const number = (value) => value.toLocaleString(init.locale || undefined, { maximumFractionDigits: 1 })
  const bedText = `${number(bed.width)} × ${number(bed.depth)} × ${number(bed.height)} mm`
  if (size.x > bed.width + eps || size.y > bed.depth + eps || size.z > bed.height + eps) {
    return (labels['bed.tooLarge'] || 'Larger than the print bed ({0})').replace('{0}', bedText)
  }
  // Mitte: der Slicer legt das Modell selbst aufs Bett, nur die Größe zählt
  if (bed.center) return null
  const area = bedArea()
  if (bounds.min.x < area.min.x - eps || bounds.max.x > area.max.x + eps || bounds.min.y < area.min.y - eps ||
    bounds.max.y > area.max.y + eps || bounds.max.z > area.max.z + eps) {
    return labels['bed.outside'] || 'Partly outside the print bed'
  }
  if (bounds.min.z < -eps) return labels['bed.below'] || 'Partly below the print bed (z < 0)'
  return null
}

function updateBed() {
  if (bedObject) {
    scene.remove(bedObject)
    bedObject.traverse((child) => { child.geometry?.dispose(); child.material?.dispose() })
    bedObject = null
  }
  if (bedShown()) {
    const area = bedArea()
    const problem = !!bedProblem()
    const color = problem ? (theme.warning || '#c27d04') : (theme.active || '#3574f0')
    bedObject = new Group()
    const z = area.min.z - 0.002 * Math.max(bed.width, bed.depth)
    const plate = new Mesh(
      new PlaneGeometry(bed.width, bed.depth),
      new MeshBasicMaterial({ color, transparent: true, opacity: theme.dark ? 0.08 : 0.06, depthWrite: false, side: DoubleSide }),
    )
    plate.position.set((area.min.x + area.max.x) / 2, (area.min.y + area.max.y) / 2, z)
    plate.renderOrder = -2
    const outline = (height, opacity) => {
      const points = [[area.min.x, area.min.y], [area.max.x, area.min.y], [area.max.x, area.max.y], [area.min.x, area.max.y], [area.min.x, area.min.y]]
      const geometry = new BufferGeometry().setFromPoints(points.map(([x, y]) => new Vector3(x, y, height)))
      return new Line(geometry, new LineBasicMaterial({ color, transparent: true, opacity }))
    }
    bedObject.add(plate, outline(z, 0.9))
    // Bauraum nur andeuten, wenn das Modell zu hoch ist
    if (problem && hasModel && bounds.max.z > area.max.z) {
      bedObject.add(outline(area.max.z, 0.6))
      const corners = []
      for (const x of [area.min.x, area.max.x]) for (const y of [area.min.y, area.max.y]) corners.push(new Vector3(x, y, z), new Vector3(x, y, area.max.z))
      bedObject.add(new LineSegments(new BufferGeometry().setFromPoints(corners), new LineBasicMaterial({ color, transparent: true, opacity: 0.35 })))
    }
    scene.add(bedObject)
  }
  requestRender()
}

function setBed(next) {
  bed = next
  updateGrid()
  updateBed()
  updateInfo()
  updateToolbar()
}

function toggleBed() {
  settings.bed = !settings.bed
  store()
  updateGrid()
  updateBed()
  updateInfo()
  updateToolbar()
}

// --- Messen: Punkte auf dem Modell anklicken (nahe Ecken rasten ein) ---
// Abstand: zwei Punkte. Winkel: drei Punkte, der zweite ist der Scheitel. Durchmesser: drei Punkte auf einem Kreis
// (Rand eines Lochs) - die Ecken eines Vielecks aus $fn liegen genau auf dem Kreis, der Wert stimmt also exakt.

const MEASURE_ICONS = { distance: 'measure', angle: 'measureAngle', diameter: 'measureDiameter', hole: 'measureHole', area: 'measureArea' }
const measure = { on: false, mode: 'distance', points: [], marker: null, hole: null, failed: false, area: null }
const measureNeeds = () => (measure.mode === 'hole' || measure.mode === 'area' ? 1 : measure.mode === 'distance' ? 2 : 3)
const raycaster = new Raycaster()
const measureLabel = document.createElement('div')
measureLabel.className = 'measure-label'
measureLabel.hidden = true
measureLabel.innerHTML = '<div class="texts"><div class="main"></div><div class="parts"></div></div><button type="button" class="keep"></button>'
document.body.appendChild(measureLabel)
// Stecknadel im Schild: Messung behalten, ohne den Umweg über das Lineal-Menü
const measureKeepButton = measureLabel.querySelector('.keep')
measureKeepButton.dataset.tip = labels['measure.keepHere'] || 'Keep this measurement'
measureKeepButton.innerHTML = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" stroke-linecap="round">${icons.pin}</svg>`
measureKeepButton.addEventListener('pointerdown', (event) => event.stopPropagation())
measureKeepButton.addEventListener('click', (event) => { event.stopPropagation(); keepMeasure() })

// Behaltene Messungen: Mülleimer neben dem Schild (HTML, steht so nicht im Bild der Ansicht oder im GIF)
const keptButtons = document.createElement('div')
keptButtons.className = 'kept-buttons'
document.body.appendChild(keptButtons)

function updateKeptButtons() {
  const groups = kept.children
  while (keptButtons.children.length > groups.length) keptButtons.lastChild.remove()
  while (keptButtons.children.length < groups.length) {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'kept-remove'
    button.innerHTML = icons.trash ? `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" stroke-linecap="round">${icons.trash}</svg>` : '×'
    button.dataset.tip = labels['measure.removeKept'] || 'Remove this measurement'
    button.addEventListener('pointerdown', (event) => event.stopPropagation())
    button.addEventListener('click', (event) => {
      event.stopPropagation()
      const group = kept.children[Number(button.dataset.index)]
      if (!group) return
      kept.remove(group)
      disposeGroup(group)
      updateToolbar()
      requestRender()
    })
    keptButtons.appendChild(button)
  }
  const rect = renderer.domElement.getBoundingClientRect()
  const at = new Vector3()
  groups.forEach((group, index) => {
    const button = keptButtons.children[index]
    button.dataset.index = String(index)
    const sprite = group.children.find((child) => child.isSprite)
    if (!sprite || recording) { button.hidden = true; return }
    sprite.getWorldPosition(at)
    const screen = at.project(camera)
    button.hidden = screen.z > 1
    // So hoch wie das Schild, quadratisch, mit kleinem Abstand rechts daneben
    const height = sprite.userData.pixels[1]
    button.style.width = button.style.height = `${height}px`
    button.style.left = `${((screen.x + 1) / 2) * rect.width + sprite.userData.pixels[0] / 2 + 3}px`
    button.style.top = `${((1 - screen.y) / 2) * rect.height}px`
  })
}

// Solange Punkte fehlen, steht unten, was zu klicken ist und wie viele Punkte schon gesetzt sind
const measureHint = document.createElement('div')
measureHint.className = 'measure-hint'
measureHint.hidden = true
document.body.appendChild(measureHint)

function updateMeasureHint() {
  const missing = measure.on && measure.points.length < measureNeeds()
  measureHint.hidden = !missing
  if (!missing) return
  const name = { distance: 'measureDistance', angle: 'measureAngle', diameter: 'measureDiameter', hole: 'measureHole', area: 'measureArea' }[measure.mode]
  const text = measure.mode === 'hole'
    ? `${label(name)} · ${measure.failed ? (labels['measure.noHole'] || 'No round wall here') : (labels['measure.holeHint'] || 'click on the wall of a hole or pin')}`
    : measure.mode === 'area' ? `${label(name)} · ${labels['measure.areaHint'] || 'click a face · Shift+click adds more'}`
    : `${label(name)} · ${measure.points.length}/${measureNeeds()}`
  if (measureHint.textContent !== text) measureHint.textContent = text
}

function toggleMeasure() {
  measure.on = !measure.on
  if (measure.on && layFlat.on) setLayFlat(false)
  if (measure.on && faceText.on) setFaceText(false)
  if (!measure.on) clearMeasure()
  requestRender()
  renderer.domElement.style.cursor = measure.on ? 'crosshair' : ''
  updateToolbar()
}

/** Messart wählen; die aktive noch einmal gewählt schaltet das Messen aus. */
function setMeasureMode(mode) {
  if (measure.on && measure.mode === mode) return toggleMeasure()
  measure.mode = mode
  clearMeasure()
  if (!measure.on) toggleMeasure()
  else updateToolbar()
}

/**
 * Kreis durch drei Punkte: Mittelpunkt, Radius und Normale der Ebene; null, wenn sie (fast) auf einer Geraden liegen.
 */
function circleThrough(a, b, c) {
  const ab = b.clone().sub(a)
  const ac = c.clone().sub(a)
  const normal = ab.clone().cross(ac)
  const n2 = normal.lengthSq()
  if (n2 < 1e-12 * ab.lengthSq() * ac.lengthSq() || n2 === 0) return null
  // Umkreismittelpunkt: a + (|ac|² (ab × ac) × ab + |ab|² ac × (ab × ac)) / (2 |ab × ac|²)
  const offset = normal.clone().cross(ab).multiplyScalar(ac.lengthSq()).add(ac.clone().cross(normal).multiplyScalar(ab.lengthSq())).divideScalar(2 * n2)
  return { center: a.clone().add(offset), radius: offset.length(), normal: normal.normalize() }
}

/** Winkel bei b zwischen den Schenkeln nach a und c, in Grad; null bei einem Schenkel ohne Länge. */
function angleAt(a, b, c) {
  const u = a.clone().sub(b)
  const v = c.clone().sub(b)
  if (u.lengthSq() === 0 || v.lengthSq() === 0) return null
  return (u.angleTo(v) * 180) / Math.PI
}

function clearMeasure() {
  measure.points = []
  measure.hole = null
  measure.area = null
  measure.failed = false
  if (measure.marker) {
    scene.remove(measure.marker)
    measure.marker.traverse((child) => { child.geometry?.dispose(); child.material?.dispose() })
    measure.marker = null
  }
  measureLabel.hidden = true
  requestRender()
}

/** Punkt unter der Maus auf dem Modell; liegt eine Ecke des Dreiecks nah (12 px), die Ecke. */
function pick(event) {
  if (!model) return null
  const rect = renderer.domElement.getBoundingClientRect()
  const mouse = new Vector2(((event.clientX - rect.left) / rect.width) * 2 - 1, -((event.clientY - rect.top) / rect.height) * 2 + 1)
  raycaster.setFromCamera(mouse, camera)
  const hits = raycaster.intersectObject(model, true).filter((hit) => !section.on || clipPlane.distanceToPoint(hit.point) >= -1e-6)
  const hit = hits[0]
  if (!hit) return null
  let best = hit.point.clone()
  if (hit.face) {
    const position = hit.object.geometry.attributes.position
    let bestDistance = 12
    for (const index of [hit.face.a, hit.face.b, hit.face.c]) {
      const vertex = new Vector3().fromBufferAttribute(position, index).applyMatrix4(hit.object.matrixWorld)
      const screen = vertex.clone().project(camera)
      const dx = ((screen.x - mouse.x) / 2) * rect.width
      const dy = ((screen.y - mouse.y) / 2) * rect.height
      const distance = Math.hypot(dx, dy)
      if (distance < bestDistance) {
        bestDistance = distance
        best = vertex
      }
    }
  }
  return best
}

function addMeasurePoint(point) {
  if (measure.points.length >= measureNeeds()) clearMeasure()
  measure.points.push(point)
  if (measure.marker) {
    scene.remove(measure.marker)
    measure.marker.traverse((child) => { child.geometry?.dispose(); child.material?.dispose() })
  }
  const group = new Group()
  const radius = Math.max((hasModel ? bounds.getSize(new Vector3()).length() : 50) / 250, 0.05)
  for (const p of measure.points) {
    const dot = new Mesh(new SphereGeometry(radius, 12, 8), new MeshBasicMaterial({ color: theme.active || '#3574f0', depthTest: false }))
    dot.position.copy(p)
    dot.renderOrder = 10
    group.add(dot)
  }
  const addLine = (points) => {
    const line = new Line(new BufferGeometry().setFromPoints(points), new LineBasicMaterial({ color: theme.active || '#3574f0', depthTest: false }))
    line.renderOrder = 10
    group.add(line)
  }
  if (measure.mode === 'diameter') {
    const circle = measure.points.length === 3 ? circleThrough(...measure.points) : null
    if (circle) {
      // Kreis in seiner Ebene: zwei Achsen senkrecht zur Normalen
      const u = measure.points[0].clone().sub(circle.center).normalize()
      const v = circle.normal.clone().cross(u)
      const ring = []
      for (let i = 0; i <= 96; i++) {
        const angle = (i / 96) * Math.PI * 2
        ring.push(circle.center.clone().addScaledVector(u, Math.cos(angle) * circle.radius).addScaledVector(v, Math.sin(angle) * circle.radius))
      }
      addLine(ring)
      // Durchmesser durch den ersten Punkt
      addLine([measure.points[0], circle.center.clone().multiplyScalar(2).sub(measure.points[0])])
    }
  } else if (measure.points.length >= 2) {
    addLine(measure.points)
  }
  measure.marker = group
  scene.add(group)
  requestRender()
}

function updateMeasureLabel() {
  updateMeasureHint()
  measure.keepText = null
  if (measure.points.length !== measureNeeds()) {
    measureLabel.hidden = true
    return
  }
  const [a, b, c] = measure.points
  const number = (value) => value.toLocaleString(init.locale || undefined, { maximumFractionDigits: 2 })
  // Text und Stelle des Schilds je Messart
  let text
  let detail
  let anchor
  if (measure.mode === 'angle') {
    const angle = angleAt(a, b, c)
    text = angle === null ? '–' : `${number(angle)}°`
    detail = `${number(a.distanceTo(b))} mm · ${number(c.distanceTo(b))} mm`
    anchor = b.clone()
  } else if (measure.mode === 'area' && measure.area) {
    const area = measure.area
    const square = (size) => size < 100 ? `${number(size)} mm²` : size >= 1e6 ? `${number(size / 1e6)} m²` : `${number(size / 100)} cm²`
    text = square(area.size)
    const parts = [`${labels['measure.perimeter'] || 'perimeter'} ${number(area.perimeter)} mm`]
    if (area.count > 1) parts.push((labels['measure.areaCount'] || '{0} faces').replace('{0}', String(area.count)))
    else if (area.kind) parts.unshift(area.kind)
    detail = parts.join(' · ')
    // Löcher, Gravur oder erhabener Text in der Fläche: dazu die Werte des ganzen Umrisses
    if (area.outline) detail += `\n${labels['measure.outline'] || 'whole outline'} ${square(area.outline.size)} · ${labels['measure.perimeter'] || 'perimeter'} ${number(area.outline.perimeter)} mm`
    anchor = area.anchor.clone()
  } else if (measure.mode === 'hole' && measure.hole) {
    const hole = measure.hole
    const kind = hole.hole ? (labels['measure.hole'] || 'Hole') : (labels['measure.pin'] || 'Pin')
    const length = `${labels['measure.length'] || 'length'} ${number(hole.length)} mm`
    const around = (radius) => number(2 * Math.PI * radius)
    const circumference = labels['measure.circumference'] || 'circumference'
    if (hole.type === 'torus') {
      text = `⌀ ${number(hole.radius * 2)} / ${number(hole.radius2 * 2)} mm (${labels['measure.outerInner'] || 'outside / inside'})`
      detail = `${hole.hole ? (labels['measure.torusGroove'] || 'Groove (torus)') : (labels['measure.torus'] || 'Ring (torus)')} · ` +
        `${labels['measure.tube'] || 'tube'} ⌀ ${number(hole.tube * 2)} mm (r ${number(hole.tube)}) · ` +
        `${labels['measure.centerline'] || 'centerline'} ⌀ ${number(hole.ring * 2)} mm, ${labels['measure.length'] || 'length'} ${around(hole.ring)} mm`
    } else if (hole.type === 'cone') {
      text = `⌀ ${number(hole.radius * 2)} → ${number(hole.radius2 * 2)} mm`
      detail = `${kind}, ${labels['measure.cone'] || 'cone'} ${hole.angle.toLocaleString(init.locale || undefined, { maximumFractionDigits: 1 })}° · ${length} · ${circumference} ${around(hole.radius)} → ${around(hole.radius2)} mm`
    } else if (hole.type === 'sphere') {
      text = `⌀ ${number(hole.radius * 2)} mm`
      detail = `${hole.hole ? (labels['measure.sphereHole'] || 'Hollow sphere') : (labels['measure.sphere'] || 'Sphere')} · r ${number(hole.radius)} mm · ${circumference} ${around(hole.radius)} mm`
    } else {
      text = `⌀ ${number(hole.radius * 2)} mm`
      detail = `${kind} · r ${number(hole.radius)} mm · ${length} · ${circumference} ${around(hole.radius)} mm`
    }
    // Schild rechts neben dem Kreis (vom Betrachter aus), damit es den Ring nicht verdeckt
    const right = new Vector3(1, 0, 0).applyQuaternion(camera.quaternion).projectOnPlane(hole.axis)
    anchor = right.lengthSq() > 1e-9 ? hole.anchor.clone().addScaledVector(right.normalize(), hole.anchorRadius ?? hole.radius) : hole.anchor.clone()
  } else if (measure.mode === 'diameter') {
    const circle = circleThrough(a, b, c)
    text = circle ? `⌀ ${number(circle.radius * 2)} mm` : '–'
    detail = circle ? `r ${number(circle.radius)} mm` : labels['measure.collinear'] || ''
    anchor = circle ? circle.center.clone() : b.clone()
  } else {
    const d = b.clone().sub(a)
    text = `${number(d.length())} mm`
    detail = `Δx ${number(Math.abs(d.x))} · Δy ${number(Math.abs(d.y))} · Δz ${number(Math.abs(d.z))}`
    anchor = a.clone().add(b).multiplyScalar(0.5)
  }
  measure.keepText = text === '–' ? null : text
  measure.keepAnchor = anchor.clone()
  measureLabel.classList.toggle('side', measure.mode === 'hole' || measure.mode === 'area')
  // Nur Texte tauschen: Ein neu angelegter Knopf unter dem Zeiger verschluckte sonst den Klick
  const main = measureLabel.querySelector('.main')
  const parts = measureLabel.querySelector('.parts')
  if (main.textContent !== text) main.textContent = text
  if (parts.textContent !== detail) parts.textContent = detail
  measureKeepButton.hidden = !measure.keepText
  const middle = anchor.project(camera)
  const rect = renderer.domElement.getBoundingClientRect()
  measureLabel.style.left = `${((middle.x + 1) / 2) * rect.width}px`
  measureLabel.style.top = `${((1 - middle.y) / 2) * rect.height}px`
  measureLabel.hidden = middle.z > 1
  // Seitliches Schild, das rechts über den Rand ragt: nach links schieben, bis es passt
  if (!measureLabel.hidden && measureLabel.classList.contains('side')) {
    const box = measureLabel.getBoundingClientRect()
    const overflow = box.right - (rect.left + rect.width - 8)
    if (overflow > 0) measureLabel.style.left = `${parseFloat(measureLabel.style.left) - overflow}px`
  }
}

// --- Bemaßung und behaltene Messungen: Linien und Schilder in der Szene (Sprites), so stehen sie auch im Bild der Ansicht ---

const labelSprites = new Set()
let dimensions = null
const kept = new Group()   // behaltene Messungen, je eine Gruppe aus Punkten, Linien und Schild
scene.add(kept)

/** Schild mit [text] als Sprite; die Größe in Pixeln hält updateLabelScales bei jedem Zoom gleich. */
function makeLabel(text) {
  const ratio = Math.max(2, window.devicePixelRatio || 1)
  const fontSize = (theme.fontSize || 12) * ratio
  const font = `${fontSize}px ${theme.font && !theme.font.startsWith('.') ? `"${theme.font}", ` : ''}system-ui, sans-serif`
  const canvas = document.createElement('canvas')
  const context = canvas.getContext('2d')
  context.font = font
  const width = Math.ceil(context.measureText(text).width + 14 * ratio)
  const height = Math.ceil(fontSize + 8 * ratio)
  canvas.width = width
  canvas.height = height
  context.font = font
  context.fillStyle = theme.panel || 'rgba(255, 255, 255, 0.92)'
  context.strokeStyle = theme.border || '#c9ccd6'
  context.lineWidth = ratio
  context.beginPath()
  context.roundRect(ratio / 2, ratio / 2, width - ratio, height - ratio, 5 * ratio)
  context.fill()
  context.stroke()
  context.fillStyle = theme.fg || '#1e1f22'
  context.textAlign = 'center'
  context.textBaseline = 'middle'
  context.fillText(text, width / 2, height / 2 + ratio / 2)
  const texture = new CanvasTexture(canvas)
  texture.colorSpace = SRGBColorSpace
  const sprite = new Sprite(new SpriteMaterial({ map: texture, depthTest: false, transparent: true }))
  sprite.userData.pixels = [width / ratio, height / ratio]
  sprite.renderOrder = 20
  labelSprites.add(sprite)
  return sprite
}

function disposeGroup(group) {
  group.traverse((child) => {
    child.geometry?.dispose()
    if (child.material) {
      child.material.map?.dispose()
      child.material.dispose()
    }
    if (child.isSprite) labelSprites.delete(child)
  })
}

/** Schilder gleich groß auf dem Bildschirm, egal wie nah die Kamera ist. */
function updateLabelScales() {
  const at = new Vector3()
  for (const sprite of labelSprites) {
    sprite.getWorldPosition(at)
    const size = worldPerPixel(at)
    sprite.scale.set(sprite.userData.pixels[0] * size, sprite.userData.pixels[1] * size, 1)
  }
}

function setDimensions(on) {
  settings.dimensions = !!on
  store()
  buildDimensions()
  updateToolbar()
}

/**
 * Ausdehnung des Modells in den Randvierteln: höchster Punkt im linken und rechten Viertel (X) für die Höhenmaße,
 * Ausdehnung in X und Y im unteren und oberen Viertel (Z) für Breite und Tiefe.
 */
function bandExtents() {
  const { min, max } = bounds
  const bandX = (max.x - min.x) * 0.25, bandZ = (max.z - min.z) * 0.25
  const box = () => ({ x: [Infinity, -Infinity], y: [Infinity, -Infinity] })
  const result = { left: -Infinity, right: -Infinity, bottom: box(), top: box() }
  const grow = (b, p) => {
    if (p.x < b.x[0]) b.x[0] = p.x
    if (p.x > b.x[1]) b.x[1] = p.x
    if (p.y < b.y[0]) b.y[0] = p.y
    if (p.y > b.y[1]) b.y[1] = p.y
  }
  const p = new Vector3()
  model?.traverse((child) => {
    if (!child.isMesh || !child.visible) return
    const position = child.geometry.attributes.position
    if (!position) return
    child.updateMatrixWorld(true)
    const step = Math.max(1, Math.floor(position.count / 200000))
    for (let i = 0; i < position.count; i += step) {
      p.fromBufferAttribute(position, i).applyMatrix4(child.matrixWorld)
      if (p.x <= min.x + bandX && p.z > result.left) result.left = p.z
      if (p.x >= max.x - bandX && p.z > result.right) result.right = p.z
      if (p.z <= min.z + bandZ) grow(result.bottom, p)
      if (p.z >= max.z - bandZ) grow(result.top, p)
    }
  })
  if (!Number.isFinite(result.left)) result.left = max.z
  if (!Number.isFinite(result.right)) result.right = max.z
  for (const b of [result.bottom, result.top]) if (!Number.isFinite(b.x[0])) Object.assign(b, { x: [min.x, max.x], y: [min.y, max.y] })
  return result
}

/** Breite, Tiefe und Höhe als Maßlinien an der Vorderkante, rechts und an der vorderen Ecke der höheren Seite. */
function buildDimensions() {
  if (dimensions) {
    scene.remove(dimensions)
    disposeGroup(dimensions)
    dimensions = null
  }
  if (!settings.dimensions || !hasModel) return requestRender()
  const { min, max } = bounds
  const size = bounds.getSize(new Vector3())
  const off = Math.max(size.x, size.y, size.z) * 0.08 || 1
  const number = (value) => `${value.toLocaleString(init.locale || undefined, { maximumFractionDigits: 2 })} mm`
  const group = new Group()
  const points = []
  const line = (x1, y1, z1, x2, y2, z2) => points.push(new Vector3(x1, y1, z1), new Vector3(x2, y2, z2))
  const label = (text, x, y, z) => {
    const sprite = makeLabel(text)
    sprite.position.set(x, y, z)
    group.add(sprite)
  }
  const bands = bandExtents()
  // Ein Maß zählt als eigener Absatz, wenn es deutlich kürzer ist als das ganze (Sockel, schmale Wand oben)
  const step = (length, full) => length < full * 0.9 && length > full * 0.05
  // Breite (X) vor der Vorderkante in Höhe [z], mit Hilfslinien von den Ecken
  const width = (x0, x1, y0, z) => {
    const front = y0 - off
    line(x0, y0, z, x0, front - off * 0.25, z)
    line(x1, y0, z, x1, front - off * 0.25, z)
    line(x0, front, z, x1, front, z)
    label(number(x1 - x0), (x0 + x1) / 2, front, z)
  }
  // Tiefe (Y) rechts daneben
  const depth = (y0, y1, x1, z) => {
    const right = x1 + off
    line(x1, y0, z, right + off * 0.25, y0, z)
    line(x1, y1, z, right + off * 0.25, y1, z)
    line(right, y0, z, right, y1, z)
    label(number(y1 - y0), right, (y0 + y1) / 2, z)
  }
  // Das ganze Maß unten (bzw. oben, wenn das Modell oben breiter ist), das schmalere Viertel zusätzlich
  const flat = size.z <= 1e-9
  const topWider = (b) => !flat && b.top.x[1] - b.top.x[0] > b.bottom.x[1] - b.bottom.x[0] + 1e-6
  const topDeeper = (b) => !flat && b.top.y[1] - b.top.y[0] > b.bottom.y[1] - b.bottom.y[0] + 1e-6
  const xMainTop = topWider(bands), yMainTop = topDeeper(bands)
  width(min.x, max.x, min.y, xMainTop ? max.z : min.z)
  depth(min.y, max.y, max.x, yMainTop ? max.z : min.z)
  if (!flat) {
    const other = xMainTop ? bands.bottom : bands.top
    if (step(other.x[1] - other.x[0], size.x)) width(other.x[0], other.x[1], other.y[0], xMainTop ? min.z : max.z)
    const otherY = yMainTop ? bands.bottom : bands.top
    if (step(otherY.y[1] - otherY.y[0], size.y)) depth(otherY.y[0], otherY.y[1], otherY.x[1], yMainTop ? min.z : max.z)
  }
  // Höhe (Z) an der vorderen Ecke, auf deren Seite das Modell am höchsten ist; ist die andere Seite deutlich niedriger
  // (Sockel, Absatz), steht dort deren Höhe (nicht bei flachen Modellen)
  if (!flat) {
    const leftMain = bands.left > bands.right + size.z * 1e-3
    const height = (x, top, outward) => {
      const cx = x + outward * off * 0.7, cy = min.y - off * 0.7
      line(x, min.y, top, cx + outward * off * 0.2, cy - off * 0.2, top)
      line(cx, cy, min.z, cx, cy, top)
      label(number(top - min.z), cx, cy, (min.z + top) / 2)
    }
    height(leftMain ? min.x : max.x, max.z, leftMain ? -1 : 1)
    const other = leftMain ? bands.right : bands.left
    if (step(other - min.z, size.z)) height(leftMain ? max.x : min.x, other, leftMain ? 1 : -1)
  }
  const lines = new LineSegments(new BufferGeometry().setFromPoints(points),
    new LineBasicMaterial({ color: theme.dark ? '#c9ccd6' : '#3b3e45', depthTest: false, transparent: true, opacity: 0.8 }))
  lines.renderOrder = 15
  group.add(lines)
  dimensions = group
  scene.add(group)
  requestRender()
}

/** Laufende Messung stehen lassen: Punkte, Linien und ein Schild mit dem Ergebnis bleiben, bis sie entfernt werden. */
function keepMeasure() {
  if (!measure.marker || !measure.keepText) return
  const group = measure.marker
  measure.marker = null
  group.userData.text = measure.keepText
  const sprite = makeLabel(measure.keepText)
  sprite.position.copy(measure.keepAnchor)
  group.add(sprite)
  kept.add(group)
  clearMeasure()
  updateMeasureHint()
  updateToolbar()
  requestRender()
}

function clearKept() {
  for (const group of [...kept.children]) {
    kept.remove(group)
    disposeGroup(group)
  }
  updateToolbar()
  requestRender()
}

// --- Loch oder Zapfen mit einem Klick: zusammenhängende, glatt gekrümmte Wand um den Treffer, darauf ein Zylinder ---

const HOLE_MAX_BEND = 50      // Grad zwischen benachbarten Flächen der Wand ($fn = 8 hat 45°)
const HOLE_MAX_FACES = 20000
const HOLE_RIM_PIXELS = 20     // Klick neben einem Loch: so weit darf der Rand entfernt sein

/**
 * Loch oder Zapfen am Treffer: Wand um das getroffene Dreieck sammeln (über gemeinsame Kanten, solange der Knick klein
 * ist), die Achse als die Richtung senkrecht zu allen Normalen bestimmen (kleinster Eigenvektor) und einen Kreis durch
 * die Ecken legen. Liegt der Treffer auf einer ebenen Fläche (z. B. neben dem Loch, von oben gesehen), werden die runden
 * Wände hinter den Kanten dieser Fläche in Klicknähe versucht und die gewählt, deren Rand dem Klick am nächsten liegt.
 * Null, wenn nichts davon ein Zylinder ist (eben, Kugel, nur eine Fläche).
 */
function fitHole(hit) {
  if (hit.faceIndex == null) return null
  const net = holeNet()
  const offset = net.offsets.get(hit.object)
  if (offset === undefined) return null
  const direct = fitWall(net, offset + hit.faceIndex, hit.point)
  if (direct.hole) return direct.hole
  if (!direct.flat) return null
  // Kanten der ebenen Fläche, hinter denen es anders weitergeht, nach Abstand zum Klick
  const candidates = []
  for (const t of direct.plane) {
    for (let k = 0; k < 3; k++) {
      const a = net.corners[t * 3 + k], b = net.corners[t * 3 + (k + 1) % 3]
      for (const other of net.edges.get(edgeKey(a, b)) || []) {
        if (direct.plane.has(other)) continue
        const middle = net.points[a].clone().add(net.points[b]).multiplyScalar(0.5)
        candidates.push({ t: other, distance: middle.distanceTo(hit.point) })
      }
    }
  }
  candidates.sort((x, y) => x.distance - y.distance)
  // Nur Ränder, die höchstens so weit vom Klick entfernt sind (in Bildschirm-Pixeln)
  const tolerance = HOLE_RIM_PIXELS * worldPerPixel(hit.point)
  let best = null
  const tried = new Set()
  let attempts = 0
  for (const { t, distance } of candidates) {
    if (attempts >= 12 || distance > tolerance * 4) break
    if (tried.has(t)) continue
    attempts++
    const result = fitWall(net, t, hit.point)
    for (const face of result.region) tried.add(face)
    tried.add(t)
    if (!result.hole) continue
    // Abstand des Klicks vom Rand des Kreises (in der Ebene senkrecht zur Achse)
    const offset = hit.point.clone().sub(result.hole.start).projectOnPlane(result.hole.axis).length()
    const gap = Math.abs(offset - result.hole.radius)
    if (gap <= tolerance && (!best || gap < best.gap)) best = { hole: result.hole, gap }
  }
  return best?.hole || null
}

/** Wie viele mm ein Bildschirm-Pixel an der Stelle [point] ausmacht. */
function worldPerPixel(point) {
  const height = renderer.domElement.clientHeight || 1
  if (camera.isOrthographicCamera) return (camera.top - camera.bottom) / camera.zoom / height
  const distance = point.distanceTo(camera.position)
  return (2 * distance * Math.tan((camera.fov * Math.PI) / 360)) / height
}

const edgeKey = (a, b) => (a < b ? a * 67108864 + b : b * 67108864 + a)

let holeNetCache = null

/**
 * Dreiecke aller sichtbaren Meshes des Modells mit zusammengefassten Ecken und Kanten → Dreiecke. Über alle Meshes, weil der
 * 3MF-Loader ein Objekt je Material teilt: Bei OpenSCAD tragen die Wände eines Lochs die Farbe des abgezogenen Körpers und
 * liegen in einem anderen Mesh als die Fläche drumherum. Gemerkt, bis sich Modell, Achse oder Sichtbarkeit ändern.
 */
function holeNet() {
  if (holeNetCache?.model === model && holeNetCache.version === modelVersion) return holeNetCache.net
  const size = hasModel ? bounds.getSize(new Vector3()).length() : 100
  const quantum = Math.max(size * 1e-7, 1e-7)
  const ids = new Map()
  const points = []
  const meshes = []
  let total = 0
  model.updateMatrixWorld(true)
  model.traverse((child) => {
    if (!child.isMesh || !child.visible || !child.geometry?.attributes.position) return
    const geometry = child.geometry
    const count = Math.floor((geometry.index ? geometry.index.count : geometry.attributes.position.count) / 3)
    meshes.push({ mesh: child, count, offset: total })
    total += count
  })
  const offsets = new Map(meshes.map((m) => [m.mesh, m.offset]))
  const corners = new Int32Array(total * 3)
  const edges = new Map()
  const v = new Vector3()
  for (const { mesh, count, offset } of meshes) {
    const position = mesh.geometry.attributes.position
    const index = mesh.geometry.index
    const matrix = mesh.matrixWorld
    for (let local = 0; local < count; local++) {
      const t = offset + local
      for (let k = 0; k < 3; k++) {
        v.fromBufferAttribute(position, index ? index.getX(local * 3 + k) : local * 3 + k).applyMatrix4(matrix)
        const key = `${Math.round(v.x / quantum)},${Math.round(v.y / quantum)},${Math.round(v.z / quantum)}`
        let value = ids.get(key)
        if (value === undefined) { value = points.length; ids.set(key, value); points.push(v.clone()) }
        corners[t * 3 + k] = value
      }
      for (let k = 0; k < 3; k++) {
        const key = edgeKey(corners[t * 3 + k], corners[t * 3 + (k + 1) % 3])
        const list = edges.get(key)
        if (list) list.push(t)
        else edges.set(key, [t])
      }
    }
  }
  const normals = new Map()
  // Normale mit Länge = doppelte Fläche
  const normal = (t) => {
    let n = normals.get(t)
    if (!n) {
      const a = points[corners[t * 3]], b = points[corners[t * 3 + 1]], c = points[corners[t * 3 + 2]]
      n = new Vector3().crossVectors(b.clone().sub(a), c.clone().sub(a))
      normals.set(t, n)
    }
    return n
  }
  const net = { points, corners, edges, normal, offsets }
  holeNetCache = { model, version: modelVersion, net }
  return net
}

/**
 * Glatte Wand ab Dreieck [start] und ihre Form: { region, flat, hole }. [hole] ist ein Zylinder, Kegel oder eine Kugel
 * (`type`), oder null, wenn die Wand nichts davon ist.
 *
 * Erst die Flächen nah am Klick (zwei Schritte über Nachbarn) - so stört eine tangential anschließende Fläche (gerade
 * Wand eines Langlochs, Zylinder unter einer Senkung) die erste Schätzung nicht. Danach zählen alle Flächen der Wand,
 * deren Ecken auf der Form liegen, und die Form wird mit ihnen neu bestimmt (dreimal).
 */
function fitWall(net, start, point) {
  const { points, corners, edges, normal } = net
  const cosBend = Math.cos(HOLE_MAX_BEND * Math.PI / 180)
  const region = new Set([start])
  const queue = [start]
  while (queue.length && region.size < HOLE_MAX_FACES) {
    const t = queue.shift()
    const n = normal(t).clone().normalize()
    for (let k = 0; k < 3; k++) {
      for (const other of edges.get(edgeKey(corners[t * 3 + k], corners[t * 3 + (k + 1) % 3])) || []) {
        if (region.has(other)) continue
        const m = normal(other)
        if (m.lengthSq() === 0) continue
        // Umlaufrichtung kann bei Netzen ohne saubere Orientierung kippen - Betrag zählt
        if (Math.abs(n.dot(m.clone().normalize())) < cosBend) continue
        region.add(other)
        queue.push(other)
      }
    }
  }
  // Die ebene Fläche um den Treffer (Nachbarn mit gleicher Normale): Gibt es hier keine runde Form, versucht fitHole die
  // runden Wände hinter ihren Kanten. Nicht die ganze glatte Wand - die reicht über eine 45°-Senkung hinweg ins Loch.
  const cosPlane = Math.cos(0.5 * Math.PI / 180)
  const plane = new Set([start])
  const planeQueue = [start]
  while (planeQueue.length && plane.size < HOLE_MAX_FACES) {
    const t = planeQueue.shift()
    const n = normal(t).clone().normalize()
    for (let k = 0; k < 3; k++) {
      for (const other of edges.get(edgeKey(corners[t * 3 + k], corners[t * 3 + (k + 1) % 3])) || []) {
        if (plane.has(other) || normal(other).lengthSq() === 0) continue
        if (Math.abs(n.dot(normal(other).clone().normalize())) < cosPlane) continue
        plane.add(other)
        planeQueue.push(other)
      }
    }
  }
  const raw = normalCovariance(region, normal, false)
  const flat = raw.total > 0 && raw.values[1] / raw.total < 0.01
  if (region.size < 2 || flat) return { region, plane, flat: true, hole: null }

  const faceVertices = (faces) => {
    const ids = new Set()
    for (const t of faces) for (let k = 0; k < 3; k++) ids.add(corners[t * 3 + k])
    return [...ids]
  }
  // Nachbarn bis zu zwei Schritte weit, deren Normale höchstens [degrees] von der angeklickten abweicht
  const seedNormal = normal(start).clone().normalize()
  const nearFaces = (degrees, steps = 2) => {
    const cosNear = Math.cos(degrees * Math.PI / 180)
    let near = new Set([start])
    for (let step = 0; step < steps; step++) {
      const next = new Set(near)
      for (const t of near) {
        for (let k = 0; k < 3; k++) {
          for (const other of edges.get(edgeKey(corners[t * 3 + k], corners[t * 3 + (k + 1) % 3])) || []) {
            if (region.has(other) && Math.abs(normal(other).clone().normalize().dot(seedNormal)) >= cosNear) next.add(other)
          }
        }
      }
      near = next
    }
    return near
  }
  const fit = (faces, type) => {
    if (type === 'torus') return fitTorus(faces, net, faceVertices(faces))
    if (type !== 'sphere') {
      const rotational = fitRotational(faces, net, faceVertices(faces))
      if (rotational || type) return rotational
    }
    return fitSphere(faces, net, faceVertices(faces))
  }
  // Erste Schätzung: die Form, die die Ecken nah am Klick am besten trifft
  // Ein Drehkörper zuerst (auf wenige Ecken eines Zylinders passt auch eine Kugel). Erst weit (grob facettierte Löcher,
  // $fn = 8 knickt um 45°), dann enger (eine Senkung knickt am Zylinder darunter je nach Winkel um 20-45°)
  let shape = null
  let near = null
  for (const degrees of [HOLE_MAX_BEND, 20, 10]) {
    const faces = nearFaces(degrees)
    const candidate = fitRotational(faces, net, faceVertices(faces))
    if (candidate && candidate.residual <= 0.01) { shape = candidate; near = faces; break }
  }
  // Schließt die Wand tangential an eine Rundung an (gerundete Kante), mischen die Nachbarn beide. Dann die Achse aus
  // drei Normalen raten (sie steht auf ns - nj und ns - nk senkrecht) und nur die Flächen nehmen, die dazu passen.
  if (!shape) {
    const ring = [...nearFaces(HOLE_MAX_BEND, 3)].filter((t) => t !== start && normal(t).lengthSq() > 0)
    const units = new Map([[start, seedNormal], ...ring.map((t) => [t, normal(t).clone().normalize()])])
    // Achsen sammeln (gleiche Richtung nur einmal), nach Zahl der passenden Flächen ordnen und die erste nehmen, deren
    // Flächen wirklich einen Zylinder oder Kegel bilden
    const axes = []
    const tries = Math.min(ring.length * ring.length, 400)
    for (let i = 0; i < tries; i++) {
      const j = ring[i % ring.length], k = ring[Math.floor(i / ring.length) % ring.length]
      if (j === k) continue
      const axis = seedNormal.clone().sub(units.get(j)).cross(seedNormal.clone().sub(units.get(k)))
      if (axis.lengthSq() < 1e-10) continue
      axis.normalize()
      if (axes.some((other) => Math.abs(other.axis.dot(axis)) > 0.9998)) continue
      const c0 = seedNormal.dot(axis)
      axes.push({ axis, support: new Set([start, ...ring.filter((t) => Math.abs(units.get(t).dot(axis) - c0) < 0.01)]) })
    }
    axes.sort((a, b) => b.support.size - a.support.size)
    for (const { support } of axes.slice(0, 24)) {
      if (support.size < 3) break
      const candidate = fitRotational(support, net, faceVertices(support))
      if (candidate && candidate.residual <= 0.01) { shape = candidate; near = support; break }
    }
  }
  if (!shape) {
    for (const degrees of [HOLE_MAX_BEND, 20, 10]) {
      const faces = nearFaces(degrees)
      const candidate = fitSphere(faces, net, faceVertices(faces))
      if (candidate && candidate.residual <= 0.01) { shape = candidate; near = faces; break }
    }
  }
  // Form mit allen Flächen der Wand, die auf ihr liegen, neu bestimmen (dreimal)
  const refine = (initial, faces) => {
    let current = initial
    let used = faces
    for (let round = 0; round < 3; round++) {
      const tolerance = Math.max(current.size * 0.02, 1e-3)
      const inliers = new Set([...region].filter((t) => [0, 1, 2].every((k) => Math.abs(current.distance(points[corners[t * 3 + k]])) <= tolerance)))
      if (!inliers.has(start) || inliers.size < 2) break
      const refined = fit(inliers, current.type === 'sphere' || current.type === 'torus' ? current.type : 'rotational')
      used = inliers
      if (!refined) break
      current = refined
    }
    return { shape: current, used }
  }
  // Torus (Donut, Rundung entlang einer Kante): braucht ein größeres Stück der Wand - wachsende Nachbarschaften, zuletzt
  // die ganze glatte Wand. Auch, wenn schon ein Kegel gefunden ist, der nur einen Streifen abdeckt (grob facettierter
  // Ring: jeder Streifen ist ein Kegelstumpf) - dann gewinnt der Torus, wenn er deutlich mehr der Wand erklärt.
  const torusAround = () => {
    for (const steps of [3, 6, 12, Infinity]) {
      let faces = new Set([start])
      if (steps === Infinity) faces = region
      else for (let step = 0; step < steps; step++) {
        const next = new Set(faces)
        for (const t of faces) {
          for (let k = 0; k < 3; k++) {
            for (const other of edges.get(edgeKey(corners[t * 3 + k], corners[t * 3 + (k + 1) % 3])) || []) if (region.has(other)) next.add(other)
          }
        }
        faces = next
      }
      const candidate = fitTorus(faces, net, faceVertices(faces))
      // Strenger als bei den anderen Formen: Ein Torus mit passendem R und r schmiegt sich an fast jede glatte Wand an.
      // Die Ecken eines echten Rings (rotate_extrude) liegen genau darauf.
      if (candidate && candidate.residual <= 0.002) {
        const refined = refine(candidate, faces)
        // Der Ring muss in das Stück Wand passen, das er erklärt - sonst schmiegt sich ein riesiger Ring an eine fast
        // ebene Fläche an
        const extent = new Box3()
        for (const i of faceVertices(refined.used)) extent.expandByPoint(points[i])
        const hole = refined.shape.type === 'torus' ? refined.shape.result(refined.used, point, start) : null
        if (hole && refined.shape.residual <= 0.002 && hole.radius <= extent.getSize(new Vector3()).length()) return refined
      }
      if (steps !== Infinity && faces.size === region.size) break
    }
    return null
  }
  let result = shape ? refine(shape, near) : null
  // Deckt die Form nur einen Streifen der Wand ab (jeder Breitenkreis einer Kugel ist ein Kegelstumpf), auch Kugel und
  // Torus versuchen; es gewinnt, was deutlich mehr der Wand erklärt
  if (shape && shape.type !== 'sphere' && result.used.size < region.size * 0.7) {
    for (const degrees of [HOLE_MAX_BEND, 20, 10]) {
      const faces = nearFaces(degrees)
      const candidate = fitSphere(faces, net, faceVertices(faces))
      if (!candidate || candidate.residual > 0.01) continue
      const sphere = refine(candidate, faces)
      if (sphere.shape.type === 'sphere' && sphere.used.has(start) && sphere.used.size >= 1.5 * result.used.size) result = sphere
      break
    }
  }
  if (!result || result.used.size < region.size * 0.7) {
    const torus = torusAround()
    if (torus && torus.used.has(start) && (!result || torus.used.size >= 1.5 * result.used.size)) result = torus
  }
  if (!result) return { region, plane, flat: true, hole: null }
  shape = result.shape
  const used = result.used
  // Die angeklickte Fläche muss zur Form gehören (sonst z. B. die gerade Wand eines Langlochs)
  const tolerance = Math.max(shape.size * 0.02, 1e-3)
  if (![0, 1, 2].every((k) => Math.abs(shape.distance(points[corners[start * 3 + k]])) <= tolerance)) return { region, plane, flat: true, hole: null }
  const hole = shape.result(used, point, start)
  hole.faces = used
  return { region, plane, flat, hole }
}

/** Kovarianz der flächengewichteten Normalen, auf Wunsch um ihren Mittelwert verschoben. */
function normalCovariance(faces, normal, centered) {
  const mean = new Vector3()
  let weight = 0
  for (const t of faces) {
    const n = normal(t)
    const area = n.length()
    if (area === 0) continue
    mean.addScaledVector(n, 1)
    weight += area
  }
  if (weight > 0) mean.divideScalar(weight)
  const c = [0, 0, 0, 0, 0, 0, 0, 0, 0]
  for (const t of faces) {
    const n = normal(t)
    const area = n.length()
    if (area === 0) continue
    const x = [n.x / area, n.y / area, n.z / area]
    if (centered) { x[0] -= mean.x; x[1] -= mean.y; x[2] -= mean.z }
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) c[i * 3 + j] += area * x[i] * x[j]
  }
  const { values, vectors } = eigenSymmetric3(c)
  return { values, vectors, total: values[0] + values[1] + values[2], mean }
}

/**
 * Zylinder oder Kegel: Die Achse steht auf allen Normalen im gleichen Winkel - die Richtung, in der die Normalen um ihren
 * Mittelwert nicht streuen. Die Normalen der Flächen laufen durch die Achse (Schnittpunkt nach kleinsten Quadraten),
 * der Abstand der Ecken von ihr als Gerade über der Höhe ergibt die Radien.
 */
function fitRotational(faces, net, vertexIds) {
  const { points, corners, normal } = net
  const cov = normalCovariance(faces, normal, true)
  // Drehkörper: Die Normalen streuen um ihren Mittelwert in einer Ebene (bei einer Kugel auch quer dazu)
  if (cov.values[2] < 1e-8 || cov.values[0] > 1e-5 * cov.values[2]) return null
  const axis = cov.vectors[0].clone().normalize()
  const u = Math.abs(axis.x) < 0.9 ? new Vector3(1, 0, 0).cross(axis).normalize() : new Vector3(0, 1, 0).cross(axis).normalize()
  const v = axis.clone().cross(u)
  // Achse in der Ebene senkrecht zu ihr. Wenige Höhen (Zylinder, Kegel zwischen zwei Ringen): Ecken gleicher Höhe liegen
  // auf einem Kreis, x² + y² = 2·cx·x + 2·cy·y + E(Höhe). Viele Höhen (schräg angeschnittene Wand): Kegelgleichung
  // x² + y² = 2·cx·x + 2·cy·y + C·t² + D·t + E (bei einem Zylinder C = D = 0)
  const size = vertexIds.reduce((s, i) => Math.max(s, points[i].distanceTo(points[vertexIds[0]])), 0)
  const step = Math.max(size * 1e-4, 1e-6)
  const levels = new Map()
  const flat2 = vertexIds.map((i) => {
    const p = points[i]
    const t = p.dot(axis)
    const key = Math.round(t / step)
    if (!levels.has(key)) levels.set(key, levels.size)
    return { x: p.dot(u), y: p.dot(v), t, level: levels.get(key) }
  })
  // Für den Mittelpunkt zählen nur Höhen mit mindestens drei Ecken (die Spitze eines Kegels hat eine, eine schräg
  // angeschnittene Wand je Höhe zwei). Gibt es keine solche Höhe, gilt die Kegelgleichung über alle Ecken.
  const perLevel = new Array(levels.size).fill(0)
  for (const q of flat2) perLevel[q.level]++
  const levelIndex = new Map()
  perLevel.forEach((n, level) => { if (n >= 3) levelIndex.set(level, levelIndex.size) })
  const grouped = levelIndex.size > 0 && levelIndex.size <= 64
  if (!grouped && flat2.length < 6) return null
  const unknowns = grouped ? 2 + levelIndex.size : 5
  const m = Array.from({ length: unknowns }, () => new Array(unknowns).fill(0))
  const b = new Array(unknowns).fill(0)
  // t relativ zur Mitte, sonst werden t² und 1 bei großen Koordinaten fast gleich
  const tMid = flat2.reduce((sum, q) => sum + q.t, 0) / flat2.length
  for (const q of flat2) {
    if (grouped && !levelIndex.has(q.level)) continue
    const row = new Array(unknowns).fill(0)
    row[0] = 2 * q.x; row[1] = 2 * q.y
    if (grouped) row[2 + levelIndex.get(q.level)] = 1
    else { const t = q.t - tMid; row[2] = t * t; row[3] = t; row[4] = 1 }
    const rhs = q.x * q.x + q.y * q.y
    for (let r = 0; r < unknowns; r++) {
      if (row[r] === 0) continue
      for (let c = 0; c < unknowns; c++) m[r][c] += row[r] * row[c]
      b[r] += row[r] * rhs
    }
  }
  const solution = solveLinear(m, b)
  if (!solution) return null
  const [cx, cy] = solution
  const origin = u.clone().multiplyScalar(cx).addScaledVector(v, cy)
  // Radius über der Höhe als Gerade: ρ = ρ0 + k·t
  let st = 0, sr = 0, stt = 0, str = 0, count = 0
  const samples = flat2.map((q) => {
    const r = Math.hypot(q.x - cx, q.y - cy)
    st += q.t; sr += r; stt += q.t * q.t; str += q.t * r; count++
    return [q.t, r]
  })
  if (count < 3) return null
  const denominator = count * stt - st * st
  let slope = levels.size > 1 && Math.abs(denominator) > 1e-12 ? (count * str - st * sr) / denominator : 0
  const meanR = sr / count
  if (Math.abs(slope) < Math.tan(0.5 * Math.PI / 180)) slope = 0
  const r0 = (sr - slope * st) / count
  const radiusAt = (t) => r0 + slope * t
  let residual = 0
  for (const [t, r] of samples) residual += (r - radiusAt(t)) ** 2
  residual = Math.sqrt(residual / count) / Math.max(meanR, 1e-9)
  if (!(meanR > 0)) return null
  return {
    type: slope === 0 ? 'cylinder' : 'cone',
    residual,
    size: meanR,
    distance: (p) => {
      const d = p.clone().sub(origin)
      const t = d.dot(axis)
      return Math.hypot(d.dot(u), d.dot(v)) - radiusAt(t)
    },
    result: (used, click, seed) => {
      let min = Infinity, max = -Infinity
      for (const t of used) for (let k = 0; k < 3; k++) {
        const along = points[corners[t * 3 + k]].clone().sub(origin).dot(axis)
        min = Math.min(min, along); max = Math.max(max, along)
      }
      const along = Math.min(Math.max(click.clone().sub(origin).dot(axis), min), max)
      const seedNormal = normal(seed)
      const seedPoint = points[corners[seed * 3]]
      return {
        type: slope === 0 ? 'cylinder' : 'cone',
        radius: slope === 0 ? meanR : radiusAt(min),
        radius2: slope === 0 ? meanR : radiusAt(max),
        angle: (2 * Math.atan(Math.abs(slope)) * 180) / Math.PI,
        axis, u, v,
        start: origin.clone().addScaledVector(axis, min),
        end: origin.clone().addScaledVector(axis, max),
        anchor: origin.clone().addScaledVector(axis, along),
        anchorRadius: slope === 0 ? meanR : radiusAt(along),
        length: max - min,
        // Loch: Normalen der Wand zeigen zur Achse hin, Zapfen: von ihr weg
        hole: seedNormal.dot(seedPoint.clone().sub(origin).projectOnPlane(axis)) < 0,
      }
    },
  }
}

/**
 * Torus (Donut, auch ein Stück davon wie eine Rundung entlang einer Kante): Alle Punkte haben den Abstand r von einem
 * Kreis mit Radius R (Mittellinie des Rings). Startwert: Für das richtige r liegen die Punkte „Fläche minus r mal
 * Normale“ auf diesem Kreis (Suche über r, Ebene und Kreis dazu); danach Gauß-Newton über die Ecken mit Mittelpunkt,
 * Achse, R und r.
 */
function fitTorus(faces, net, vertexIds) {
  const { points, corners, normal } = net
  if (faces.size < 8 || vertexIds.length < 12) return null
  const items = []
  for (const t of faces) {
    const n = normal(t)
    const length = n.length()
    if (length === 0) continue
    items.push({
      m: points[corners[t * 3]].clone().add(points[corners[t * 3 + 1]]).add(points[corners[t * 3 + 2]]).divideScalar(3),
      n: n.clone().divideScalar(length),
      w: length,
    })
  }
  const box = new Box3()
  for (const i of vertexIds) box.expandByPoint(points[i])
  const size = box.getSize(new Vector3()).length()
  if (!(size > 0)) return null
  // Kreis durch die Punkte m - s·r·n: Ebene (kleinste Streuung) und algebraischer Kreis darin
  const spine = (r, sign) => {
    const centers = items.map((item) => item.m.clone().addScaledVector(item.n, -sign * r))
    const mean = new Vector3()
    for (const c of centers) mean.add(c)
    mean.divideScalar(centers.length)
    const cov = [0, 0, 0, 0, 0, 0, 0, 0, 0]
    for (const c of centers) {
      const d = [c.x - mean.x, c.y - mean.y, c.z - mean.z]
      for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) cov[i * 3 + j] += d[i] * d[j]
    }
    const axis = eigenSymmetric3(cov).vectors[0].normalize()
    const u = Math.abs(axis.x) < 0.9 ? new Vector3(1, 0, 0).cross(axis).normalize() : new Vector3(0, 1, 0).cross(axis).normalize()
    const v = axis.clone().cross(u)
    const m = [[0, 0, 0], [0, 0, 0], [0, 0, 0]]
    const b = [0, 0, 0]
    for (const c of centers) {
      const d = c.clone().sub(mean)
      const x = d.dot(u), y = d.dot(v)
      const row = [x, y, 1]
      for (let i = 0; i < 3; i++) { for (let j = 0; j < 3; j++) m[i][j] += row[i] * row[j]; b[i] -= row[i] * (x * x + y * y) }
    }
    const s = solveLinear(m, b)
    if (!s) return null
    const cx = -s[0] / 2, cy = -s[1] / 2
    const R2 = cx * cx + cy * cy - s[2]
    if (!(R2 > 0)) return null
    const R = Math.sqrt(R2)
    const center = mean.clone().addScaledVector(u, cx).addScaledVector(v, cy)
    let error = 0
    for (const c of centers) {
      const d = c.clone().sub(center)
      const h = d.dot(axis)
      error += (Math.hypot(d.dot(u), d.dot(v)) - R) ** 2 + h * h
    }
    return { center, axis, R, r, error: Math.sqrt(error / centers.length) }
  }
  let best = null
  for (const sign of [1, -1]) {
    for (let k = 0; k <= 48; k++) {
      const r = size * 0.002 * Math.pow(250, k / 48)
      const candidate = spine(r, sign)
      if (candidate && candidate.R > r * 0.05 && (!best || candidate.error < best.error)) best = { ...candidate, sign }
    }
  }
  if (!best) return null
  // Feiner um das beste r (Goldener Schnitt)
  let lo = best.r / 1.15, hi = best.r * 1.15
  for (let k = 0; k < 30; k++) {
    const a = hi - (hi - lo) / 1.618, c = lo + (hi - lo) / 1.618
    const ea = spine(a, best.sign)?.error ?? Infinity
    const ec = spine(c, best.sign)?.error ?? Infinity
    if (ea < ec) hi = c; else lo = a
  }
  best = { ...spine((lo + hi) / 2, best.sign), sign: best.sign }
  if (!best.axis) return null

  // Gauß-Newton (Levenberg-Marquardt) über die Ecken: Mittelpunkt (3), Neigung der Achse (2, je Schritt um die aktuelle
  // Achse gemessen - Winkel wie Breite/Länge wären bei senkrechter Achse unbestimmt), R, r
  const sample = vertexIds.length > 1500 ? vertexIds.filter((_, i) => i % Math.ceil(vertexIds.length / 1500) === 0) : vertexIds
  let axis0 = best.axis.clone().normalize()
  const basis = (a) => {
    const u = Math.abs(a.x) < 0.9 ? new Vector3(1, 0, 0).cross(a).normalize() : new Vector3(0, 1, 0).cross(a).normalize()
    return [u, a.clone().cross(u)]
  }
  const axisOf = (p) => {
    const [bu, bv] = basis(axis0)
    return axis0.clone().addScaledVector(bu, p[3]).addScaledVector(bv, p[4]).normalize()
  }
  let params = [best.center.x, best.center.y, best.center.z, 0, 0, best.R, best.r]
  const residuals = (p) => {
    const c = new Vector3(p[0], p[1], p[2])
    const a = axisOf(p)
    return sample.map((i) => {
      const d = points[i].clone().sub(c)
      const h = d.dot(a)
      const rho = Math.sqrt(Math.max(d.lengthSq() - h * h, 0))
      return Math.hypot(rho - p[5], h) - p[6]
    })
  }
  const cost = (res) => res.reduce((sum, x) => sum + x * x, 0)
  let current = residuals(params)
  let lambda = 1e-3
  for (let iteration = 0; iteration < 60; iteration++) {
    const J = []
    for (let j = 0; j < 7; j++) {
      const step = j === 3 || j === 4 ? 1e-7 : Math.max(size * 1e-8, 1e-10)
      const shifted = params.slice()
      shifted[j] += step
      const r1 = residuals(shifted)
      J.push(r1.map((x, i) => (x - current[i]) / step))
    }
    const A = Array.from({ length: 7 }, (_, i) => Array.from({ length: 7 }, (_, j) => J[i].reduce((sum, x, k) => sum + x * J[j][k], 0)))
    const g = Array.from({ length: 7 }, (_, i) => -J[i].reduce((sum, x, k) => sum + x * current[k], 0))
    for (let i = 0; i < 7; i++) A[i][i] *= 1 + lambda
    const delta = solveLinear(A, g)
    if (!delta) break
    const next = params.map((x, i) => x + delta[i])
    const nextResiduals = residuals(next)
    if (cost(nextResiduals) < cost(current)) {
      // Achse übernehmen, Neigung wieder auf 0
      axis0 = axisOf(next)
      params = [next[0], next[1], next[2], 0, 0, next[5], next[6]]
      current = nextResiduals
      lambda = Math.max(lambda / 10, 1e-12)
      if (delta.every((d, i) => Math.abs(d) < (i === 3 || i === 4 ? 1e-10 : size * 1e-10))) break
    } else {
      lambda *= 10
      if (lambda > 1e10) break
    }
  }
  const center = new Vector3(params[0], params[1], params[2])
  const axis = axis0.clone()
  const R = Math.abs(params[5]), r = Math.abs(params[6])
  // Ein sehr großer Ring wäre eigentlich ein Zylinder (oder Kegel) - die findet fitRotational
  // R klein gegen r: eigentlich eine Kugel (die findet fitSphere)
  if (!(r > 0) || !(R > 0) || R > 3 * size || R < 0.1 * r) return null
  const residual = Math.sqrt(cost(current) / sample.length) / r
  const u = Math.abs(axis.x) < 0.9 ? new Vector3(1, 0, 0).cross(axis).normalize() : new Vector3(0, 1, 0).cross(axis).normalize()
  const v = axis.clone().cross(u)
  const distance = (p) => {
    const d = p.clone().sub(center)
    const h = d.dot(axis)
    const rho = Math.sqrt(Math.max(d.lengthSq() - h * h, 0))
    return Math.hypot(rho - R, h) - r
  }
  return {
    type: 'torus',
    residual,
    size: r,
    distance,
    result: (used, click, seed) => ({
      type: 'torus', radius: R + r, radius2: Math.max(R - r, 0), ring: R, tube: r, center, axis, u, v,
      start: center.clone(), end: center.clone(), anchor: center.clone(), anchorRadius: R + r, length: 0,
      // Wulst: Normalen zeigen vom Ring weg; Hohlkehle (Rundung nach innen): zum Ring hin
      hole: best.sign < 0,
    }),
  }
}

/** Kugel durch die Ecken (algebraisch: x² + y² + z² + D x + E y + F z + G = 0). */
function fitSphere(faces, net, vertexIds) {
  const { points, corners, normal } = net
  if (vertexIds.length < 4) return null
  const origin = points[vertexIds[0]].clone()
  const m = [[0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0], [0, 0, 0, 0]]
  const b = [0, 0, 0, 0]
  for (const i of vertexIds) {
    const d = points[i].clone().sub(origin)
    const row = [d.x, d.y, d.z, 1]
    const rhs = -(d.x * d.x + d.y * d.y + d.z * d.z)
    for (let r = 0; r < 4; r++) {
      for (let c = 0; c < 4; c++) m[r][c] += row[r] * row[c]
      b[r] += row[r] * rhs
    }
  }
  const solution = solveLinear(m, b)
  if (!solution) return null
  const [D, E, F, G] = solution
  const center = origin.clone().add(new Vector3(-D / 2, -E / 2, -F / 2))
  const r2 = (D * D + E * E + F * F) / 4 - G
  if (!(r2 > 0)) return null
  const radius = Math.sqrt(r2)
  let residual = 0
  for (const i of vertexIds) residual += (points[i].distanceTo(center) - radius) ** 2
  residual = Math.sqrt(residual / vertexIds.length) / radius
  // Liegen die Ecken eines Dreiecks auf einer Kugel, zeigt seine Normale vom Mittelpunkt zum Umkreismittelpunkt des
  // Dreiecks - auch bei schmalen Dreiecken. Ein Stück Torus o. Ä. passt sonst ungefähr auf eine Kugel.
  const cosRadial = Math.cos(3 * Math.PI / 180)
  for (const t of faces) {
    const n = normal(t)
    if (n.lengthSq() === 0) continue
    const circle = circleThrough(points[corners[t * 3]], points[corners[t * 3 + 1]], points[corners[t * 3 + 2]])
    if (!circle) continue
    const radial = circle.center.clone().sub(center)
    if (radial.length() < radius * 1e-3) continue
    if (Math.abs(n.clone().normalize().dot(radial.normalize())) < cosRadial) return null
  }
  return {
    type: 'sphere',
    residual,
    size: radius,
    distance: (p) => p.distanceTo(center) - radius,
    result: (used, click, seed) => {
      const seedPoint = points[corners[seed * 3]]
      // Ring quer zur Blickrichtung (beim Drehen der Ansicht neu ausgerichtet, siehe showHole)
      return { type: 'sphere', radius, radius2: radius, center, start: center.clone(), end: center.clone(), anchor: center.clone(), anchorRadius: radius, length: 0, axis: new Vector3(0, 0, 1), u: new Vector3(1, 0, 0), v: new Vector3(0, 1, 0), hole: normal(seed).dot(seedPoint.clone().sub(center)) < 0 }
    },
  }
}

/** Lineares Gleichungssystem (Gauß mit Pivotsuche); null, wenn es keine eindeutige Lösung hat. */
function solveLinear(matrix, rhs) {
  const n = rhs.length
  const a = matrix.map((row, i) => [...row, rhs[i]])
  for (let col = 0; col < n; col++) {
    let pivot = col
    for (let r = col + 1; r < n; r++) if (Math.abs(a[r][col]) > Math.abs(a[pivot][col])) pivot = r
    if (Math.abs(a[pivot][col]) < 1e-12) return null
    ;[a[col], a[pivot]] = [a[pivot], a[col]]
    for (let r = 0; r < n; r++) {
      if (r === col) continue
      const factor = a[r][col] / a[col][col]
      for (let c = col; c <= n; c++) a[r][c] -= factor * a[col][c]
    }
  }
  return a.map((row, i) => row[n] / row[i])
}

/** Eigenwerte (aufsteigend) und Eigenvektoren einer symmetrischen 3x3-Matrix (Jacobi-Verfahren). */
function eigenSymmetric3(m) {
  const a = [[m[0], m[1], m[2]], [m[3], m[4], m[5]], [m[6], m[7], m[8]]]
  const vec = [[1, 0, 0], [0, 1, 0], [0, 0, 1]]
  for (let sweep = 0; sweep < 50; sweep++) {
    let off = 0
    for (let p = 0; p < 3; p++) for (let q = p + 1; q < 3; q++) off += a[p][q] * a[p][q]
    if (off < 1e-20) break
    for (let p = 0; p < 3; p++) {
      for (let q = p + 1; q < 3; q++) {
        if (Math.abs(a[p][q]) < 1e-30) continue
        const theta = (a[q][q] - a[p][p]) / (2 * a[p][q])
        const t = Math.sign(theta || 1) / (Math.abs(theta) + Math.sqrt(theta * theta + 1))
        const cos = 1 / Math.sqrt(t * t + 1), sin = t * cos
        for (let k = 0; k < 3; k++) {
          const akp = a[k][p], akq = a[k][q]
          a[k][p] = cos * akp - sin * akq
          a[k][q] = sin * akp + cos * akq
        }
        for (let k = 0; k < 3; k++) {
          const apk = a[p][k], aqk = a[q][k]
          a[p][k] = cos * apk - sin * aqk
          a[q][k] = sin * apk + cos * aqk
        }
        for (let k = 0; k < 3; k++) {
          const vkp = vec[k][p], vkq = vec[k][q]
          vec[k][p] = cos * vkp - sin * vkq
          vec[k][q] = sin * vkp + cos * vkq
        }
      }
    }
  }
  const order = [0, 1, 2].sort((i, j) => a[i][i] - a[j][j])
  return {
    values: order.map((i) => a[i][i]),
    vectors: order.map((i) => new Vector3(vec[0][i], vec[1][i], vec[2][i])),
  }
}

/** Lineares Gleichungssystem 3x3 (Cramer); null, wenn es keine eindeutige Lösung hat. */
function solve3(m, b) {
  const det = (x) => x[0][0] * (x[1][1] * x[2][2] - x[1][2] * x[2][1]) - x[0][1] * (x[1][0] * x[2][2] - x[1][2] * x[2][0]) + x[0][2] * (x[1][0] * x[2][1] - x[1][1] * x[2][0])
  const d = det(m)
  if (Math.abs(d) < 1e-18) return null
  return [0, 1, 2].map((col) => det(m.map((row, i) => row.map((value, j) => (j === col ? b[i] : value)))) / d)
}

/** Treffer unter der Maus (wie pick, aber das ganze Dreieck). */
function pickHit(event) {
  if (!model) return null
  const rect = renderer.domElement.getBoundingClientRect()
  const mouse = new Vector2(((event.clientX - rect.left) / rect.width) * 2 - 1, -((event.clientY - rect.top) / rect.height) * 2 + 1)
  raycaster.setFromCamera(mouse, camera)
  return raycaster.intersectObject(model, true).filter((hit) => hit.object.isMesh && (!section.on || clipPlane.distanceToPoint(hit.point) >= -1e-6))[0] || null
}

/**
 * Ist die ebene Fläche [plane] eine echte Fläche und nicht nur ein Streifen einer runden Wand? Die Streifen einer Rundung
 * sind etwa gleich groß und haben auf beiden Seiten einen Nachbarn; geht eine Seite glatt in eine Rundung über (Box mit
 * runden Ecken), ist sie deutlich größer als der Streifen daneben. [maxBend]: Grad bis zum Nachbarn, ab denen es eine
 * Kante ist.
 */
function isFlatSide(net, plane, maxBend) {
  const { corners, edges, normal } = net
  const cosBend = Math.cos(maxBend * Math.PI / 180)
  const cosPlane = Math.cos(0.5 * Math.PI / 180)
  const bend = (a, b) => Math.abs(normal(a).clone().normalize().dot(normal(b).clone().normalize()))
  const neighbors = (t) => [0, 1, 2].flatMap((k) => edges.get(edgeKey(corners[t * 3 + k], corners[t * 3 + (k + 1) % 3])) || [])
    .filter((other) => normal(other).lengthSq() > 0)
  const size = (faces) => { let sum = 0; for (const t of faces) sum += normal(t).length() / 2; return sum }
  const own = size(plane)
  const seen = new Set(plane)
  let similar = 0
  for (const t of plane) {
    for (const other of neighbors(t)) {
      if (seen.has(other) || bend(t, other) < cosBend) continue
      const strip = new Set([other])
      const queue = [other]
      while (queue.length && strip.size < HOLE_MAX_FACES) {
        const next = queue.shift()
        for (const n of neighbors(next)) if (!strip.has(n) && !plane.has(n) && bend(next, n) >= cosPlane) { strip.add(n); queue.push(n) }
      }
      for (const n of strip) seen.add(n)
      if (size(strip) * 1.5 > own && ++similar === 2) return false
    }
  }
  return true
}

/** Hervorhebung der Dreiecke [selected]: gefüllt mit Rand; dazu die Randkanten (sechs Zahlen je Kante) und der Umfang. */
function faceMarker(net, selected) {
  const { points, corners, edges } = net
  let perimeter = 0
  const boundary = []
  for (const t of selected) {
    for (let k = 0; k < 3; k++) {
      const a = corners[t * 3 + k], b = corners[t * 3 + (k + 1) % 3]
      const inside = (edges.get(edgeKey(a, b)) || []).filter((other) => selected.has(other)).length
      if (inside === 1) {
        perimeter += points[a].distanceTo(points[b])
        boundary.push(points[a].x, points[a].y, points[a].z, points[b].x, points[b].y, points[b].z)
      }
    }
  }
  const color = theme.active || '#3574f0'
  const positions = []
  for (const t of selected) for (let k = 0; k < 3; k++) { const p = points[corners[t * 3 + k]]; positions.push(p.x, p.y, p.z) }
  const group = new Group()
  const surface = new BufferGeometry()
  surface.setAttribute('position', new Float32BufferAttribute(positions, 3))
  group.add(new Mesh(surface, new MeshBasicMaterial({ color, transparent: true, opacity: 0.35, side: DoubleSide, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -3 })))
  if (boundary.length) {
    const lines = new BufferGeometry()
    lines.setAttribute('position', new Float32BufferAttribute(boundary, 3))
    group.add(new LineSegments(lines, new LineBasicMaterial({ color })))
  }
  return { group, boundary, perimeter }
}

/**
 * Fläche und Umfang des äußeren Umrisses der ebenen Fläche [plane], also samt Löchern, Gravur oder aufgesetztem Text darin.
 * null, wenn nichts ausgespart ist oder sich die Ränder nicht zu geschlossenen Linien verbinden lassen.
 */
function outerOutline(net, plane) {
  const { points, corners, edges, normal } = net
  const up = new Vector3()
  for (const t of plane) up.add(normal(t))
  up.normalize()
  // Randkanten in Umlaufrichtung der Dreiecke: So läuft der äußere Rand andersherum als die Ränder der Löcher
  const next = new Map()
  for (const t of plane) {
    for (let k = 0; k < 3; k++) {
      const a = corners[t * 3 + k], b = corners[t * 3 + (k + 1) % 3]
      if ((edges.get(edgeKey(a, b)) || []).filter((other) => plane.has(other)).length !== 1) continue
      if (next.has(a)) next.get(a).push(b)
      else next.set(a, [b])
    }
  }
  const outer = { size: 0, perimeter: 0 }
  let holes = 0
  const cross = new Vector3()
  const close = (loop) => {
    const origin = points[loop[0]]
    let size = 0
    let length = 0
    for (let i = 0; i < loop.length; i++) {
      const p = points[loop[i]], q = points[loop[(i + 1) % loop.length]]
      size += cross.crossVectors(p.clone().sub(origin), q.clone().sub(origin)).dot(up) / 2
      length += p.distanceTo(q)
    }
    if (size > 0) { outer.size += size; outer.perimeter += length } else if (size < -1e-6) holes++
  }
  for (const [start, targets] of next) {
    while (targets.length) {
      const path = [start]
      const at = new Map([[start, 0]])
      while (path.length) {
        const following = next.get(path[path.length - 1])?.pop()
        if (following === undefined) return null
        const seen = at.get(following)
        if (seen === undefined) { at.set(following, path.length); path.push(following); continue }
        // Schleife geschlossen; berühren sich zwei Ränder in einem Punkt, geht es davor weiter
        const loop = path.splice(seen)
        for (const point of loop) at.delete(point)
        close(loop)
        if (path.length) { at.set(following, path.length); path.push(following) }
      }
    }
  }
  return holes && outer.size > 0 ? outer : null
}

/**
 * Fläche messen: eine ebene Fläche (Nachbarn mit gleicher Normale) oder, wenn die angeklickte Wand rund ist, die ganze
 * Mantelfläche (Zylinder, Kegel, Kugel, Torus). Mit Shift kommen weitere Flächen dazu bzw. fallen wieder weg. Umfang:
 * alle Kanten am Rand der Auswahl.
 */
function pickArea(hit, add) {
  if (hit.faceIndex == null) return
  const net = holeNet()
  const offset = net.offsets.get(hit.object)
  if (offset === undefined) return
  const start = offset + hit.faceIndex
  const wall = fitWall(net, start, hit.point)
  const faces = wall.hole?.faces?.size > wall.plane.size && !isFlatSide(net, wall.plane, HOLE_MAX_BEND) ? wall.hole.faces : wall.plane
  const kind = faces === wall.plane ? (labels['measure.planar'] || 'flat face')
    : ({ cylinder: labels['measure.cylinderWall'] || 'cylinder wall', cone: labels['measure.coneWall'] || 'cone wall', sphere: labels['measure.sphereWall'] || 'sphere surface', torus: labels['measure.torusWall'] || 'torus surface' })[wall.hole.type]
  let selected = new Set(faces)
  let count = 1
  const previous = measure.area
  if (add && previous && previous.net === net) {
    selected = new Set(previous.faces)
    // Schon gewählt: wieder herausnehmen
    if (selected.has(start)) for (const t of faces) selected.delete(t)
    else for (const t of faces) selected.add(t)
    count = previous.count + (previous.faces.has(start) ? -1 : 1)
    if (selected.size === 0) return clearMeasure()
  }
  const { normal } = net
  let size = 0
  for (const t of selected) size += normal(t).length() / 2
  if (measure.marker) {
    scene.remove(measure.marker)
    measure.marker.traverse((child) => { child.geometry?.dispose(); child.material?.dispose() })
  }
  const { group, perimeter } = faceMarker(net, selected)
  measure.marker = group
  scene.add(group)
  const outline = count <= 1 && faces === wall.plane && selected.size === faces.size ? outerOutline(net, selected) : null
  measure.area = { net, faces: selected, size, perimeter, outline, count: Math.max(count, 1), kind: count <= 1 ? kind : null, anchor: hit.point.clone() }
  measure.points = [hit.point.clone()]
  updateMeasureLabel()
  requestRender()
}

function showHole(hole) {
  clearMeasure()
  measure.hole = hole
  measure.points = [hole.anchor]
  const group = new Group()
  const color = theme.active || '#3574f0'
  const ring = (center, radius, u = hole.u, v = hole.v) => {
    const points = []
    for (let i = 0; i <= 96; i++) {
      const angle = (i / 96) * Math.PI * 2
      points.push(center.clone().addScaledVector(u, Math.cos(angle) * radius).addScaledVector(v, Math.sin(angle) * radius))
    }
    const line = new Line(new BufferGeometry().setFromPoints(points), new LineBasicMaterial({ color, depthTest: false }))
    line.renderOrder = 10
    group.add(line)
  }
  if (hole.type === 'torus') {
    // Außen- und Innenrand in der Mittelebene, dazwischen die Mittellinie des Rings (blasser)
    ring(hole.center, hole.radius)
    if (hole.radius2 > 0) ring(hole.center, hole.radius2)
    const before = group.children.length
    ring(hole.center, hole.ring)
    for (const line of group.children.slice(before)) { line.material.transparent = true; line.material.opacity = 0.5 }
    measure.marker = group
    scene.add(group)
    updateMeasureLabel()
    requestRender()
    return
  }
  if (hole.type === 'sphere') {
    // Umriss der Kugel quer zur Blickrichtung
    const view = camera.position.clone().sub(hole.center).normalize()
    const u = Math.abs(view.z) < 0.9 ? new Vector3(0, 0, 1).cross(view).normalize() : new Vector3(1, 0, 0).cross(view).normalize()
    ring(hole.center, hole.radius, u, view.clone().cross(u))
    measure.marker = group
    scene.add(group)
    updateMeasureLabel()
    requestRender()
    return
  }
  ring(hole.start, hole.radius)
  if (hole.length > hole.radius * 0.05) ring(hole.end, hole.radius2)
  const axisLine = new Line(new BufferGeometry().setFromPoints([hole.start, hole.end]), new LineBasicMaterial({ color, depthTest: false, transparent: true, opacity: 0.6 }))
  axisLine.renderOrder = 10
  group.add(axisLine)
  measure.marker = group
  scene.add(group)
  updateMeasureLabel()
  requestRender()
}

// Klick (ohne Ziehen) setzt einen Punkt; Ziehen dreht wie gewohnt
let pointerDown = null
renderer.domElement.addEventListener('pointerdown', (event) => { pointerDown = { x: event.clientX, y: event.clientY } })
renderer.domElement.addEventListener('pointerup', (event) => {
  if (faceText.on && pointerDown && event.button === 0) {
    const moved = Math.hypot(event.clientX - pointerDown.x, event.clientY - pointerDown.y)
    pointerDown = null
    if (moved <= 4) pickTextFace(pickHit(event))
    return
  }
  if (layFlat.on && pointerDown && event.button === 0) {
    const moved = Math.hypot(event.clientX - pointerDown.x, event.clientY - pointerDown.y)
    pointerDown = null
    if (moved > 4) return
    const hit = pickHit(event)
    if (hit && applyLayFlat(hit)) {
      // Modus aus, die Rückmeldung bleibt noch stehen
      const text = layFlatHint.textContent
      setLayFlat(false)
      if (text !== (labels['transform.layFlatHint'] || 'Click the face that should lie on the bed · Esc cancels')) showLayFlatResult(text)
    }
    return
  }
  if (!measure.on && pointerDown && event.button === 0 && split.enabled && section.on) {
    const moved = Math.hypot(event.clientX - pointerDown.x, event.clientY - pointerDown.y)
    if (moved <= 4 && editPins(event)) { pointerDown = null; return }
  }
  if (!measure.on || !pointerDown || event.button !== 0) return
  const moved = Math.hypot(event.clientX - pointerDown.x, event.clientY - pointerDown.y)
  pointerDown = null
  if (moved > 4) return
  if (measure.mode === 'area') {
    const hit = pickHit(event)
    if (hit) pickArea(hit, event.shiftKey)
    else clearMeasure()
    return
  }
  if (measure.mode === 'hole') {
    const hit = pickHit(event)
    const hole = hit ? fitHole(hit) : null
    if (hole) showHole(hole)
    else { clearMeasure(); measure.failed = !!hit; updateMeasureHint() }
    return
  }
  const point = pick(event)
  if (point) addMeasurePoint(point)
  else clearMeasure()
})
// ⌘Z/⇧⌘Z (Strg+Z/Strg+Y): Der eingebettete Browser behält die Tasten, die IDE sieht sie nicht - an das Plugin geben
document.addEventListener('keydown', (event) => {
  if (!(event.metaKey || event.ctrlKey) || event.altKey) return
  // In Eingabefeldern (Schnitt, Winkel …) gehört ⌘Z dem Feld
  if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return
  const key = event.key.toLowerCase()
  const redo = (key === 'z' && event.shiftKey) || (key === 'y' && event.ctrlKey && !event.metaKey)
  if (key !== 'z' && !redo) return
  event.preventDefault()
  host.send({ type: 'undo', redo })
})
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return
  if (faceText.on) return setFaceText(false)
  if (layFlat.on) return setLayFlat(false)
  if (measure.points.length) clearMeasure()
  else if (measure.on) toggleMeasure()
})

// --- Schnitt: Ebene quer zu X, Y oder Z, Schnittfläche gefüllt (Rückseiten in eigener Farbe) ---

// fileAxis: gewählte Achse der Datei (X/Y/Z wie im Code), axis: die Achse der Szene, auf die sie nach „Achse oben“ fällt
const section = { on: false, fileAxis: 'z', axis: 'z', flip: false, value: 0, fraction: 0.5 }
const clipPlane = new Plane(new Vector3(0, 0, -1), 0)
let caps = null

// Rechte Spalte: Schnitt, Teilen und Druckprüfung untereinander, jedes Feld so hoch wie sein Inhalt
const rightStack = document.createElement('div')
rightStack.className = 'right-stack'
document.body.appendChild(rightStack)

const sectionPanel = document.createElement('div')
sectionPanel.className = 'section-panel'
sectionPanel.hidden = true
sectionPanel.innerHTML = `
  <span class="axes"><button type="button" data-axis="x">X</button><button type="button" data-axis="y">Y</button><button type="button" data-axis="z">Z</button></span>
  <input type="range" class="slider" min="0" max="1000" step="1">
  <label class="value"><span class="axis-name"></span> = <input type="number" class="number" step="0.1"> mm</label>
  <button type="button" class="flip"></button>
  <button type="button" class="split" hidden></button>`
rightStack.appendChild(sectionPanel)
const sectionSlider = sectionPanel.querySelector('.slider')
const sectionNumber = sectionPanel.querySelector('.number')
sectionNumber.dataset.tip = labels['section.valueTip'] || 'Position of the cut in the coordinates of the file'
sectionPanel.querySelector('.flip').dataset.tip = labels['section.flip'] || 'Show the other side'
sectionPanel.querySelector('.flip').innerHTML = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" stroke-linecap="round"><path d="M4 2.5v11M4 13.5 2 11.5M4 13.5l2-2M12 13.5v-11M12 2.5l-2 2M12 2.5l2 2"/></svg>'
for (const button of sectionPanel.querySelectorAll('[data-axis]')) {
  button.addEventListener('click', () => { section.fileAxis = button.dataset.axis; section.fraction = 0.5; updateSectionRange(); applySection() })
}
// Wert eintippen (Koordinaten der Datei): Enter oder Verlassen übernimmt, Pfeiltasten schieben um 0,1 mm
sectionNumber.addEventListener('change', () => {
  const value = Number(String(sectionNumber.value).replace(',', '.'))
  if (!Number.isFinite(value)) return updateSectionRange()
  setSectionFileValue(value)
})
sectionNumber.addEventListener('keydown', (event) => { if (event.key === 'Enter') sectionNumber.blur() })

/** Achse der Szene, auf die die Achse [fileAxis] der Datei fällt (Achse oben, Drehungen in 90°-Schritten). */
function sceneAxisOf(fileAxis) {
  if (!model) return fileAxis
  model.updateMatrixWorld(true)
  const direction = new Vector3().setComponent('xyz'.indexOf(fileAxis), 1).transformDirection(model.matrixWorld)
  const components = [Math.abs(direction.x), Math.abs(direction.y), Math.abs(direction.z)]
  return 'xyz'[components.indexOf(Math.max(...components))]
}

/** Wert der Schnittebene in Koordinaten der Datei (Szene → Datei); ohne Modell unverändert. */
function sectionFileValue(sceneValue = section.value) {
  if (!model) return sceneValue
  const point = new Vector3().setComponent('xyz'.indexOf(section.axis), sceneValue).applyMatrix4(model.matrixWorld.clone().invert())
  return point.getComponent('xyz'.indexOf(section.fileAxis))
}

/** Wert in Koordinaten der Datei → Szene. */
function sectionSceneValue(fileValue) {
  if (!model) return fileValue
  return new Vector3().setComponent('xyz'.indexOf(section.fileAxis), fileValue).applyMatrix4(model.matrixWorld).getComponent('xyz'.indexOf(section.axis))
}

/** Schnitt auf [value] (Koordinaten der Datei) setzen, auf den Umriss begrenzt. */
function setSectionFileValue(value) {
  const [min, max] = sectionLimits()
  const scene = sectionSceneValue(value)
  section.fraction = max > min ? Math.min(1, Math.max(0, (scene - min) / (max - min))) : 0.5
  updateSectionRange(scene)
  applySection()
}
sectionPanel.querySelector('.flip').addEventListener('click', () => { section.flip = !section.flip; applySection() })
const splitButton = sectionPanel.querySelector('.split')
splitButton.innerHTML = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" stroke-linecap="round"><circle cx="4" cy="4.5" r="2"/><circle cx="4" cy="11.5" r="2"/><path d="M5.7 5.6 14 11.5M5.7 10.4 14 4.5"/></svg>'
splitButton.addEventListener('click', () => requestSplit())

// Zweites Feld beim Teilen: Verbindung, weitere Schnitte, Vorschlag für das Druckbett, darunter der Hinweis
const splitPanel = document.createElement('div')
splitPanel.className = 'section-panel split-panel'
splitPanel.hidden = true
splitPanel.innerHTML = `
  <div class="split-row">
    <select class="connector"></select>
    <button type="button" class="add"></button>
    <span class="cuts"></span>
    <button type="button" class="clear"></button>
    <button type="button" class="propose"></button>
  </div>
  <div class="hint"></div>`
rightStack.appendChild(splitPanel)
const connectorSelect = splitPanel.querySelector('.connector')
for (const name of ['pins', 'filament', 'pegs', 'dovetail']) {
  connectorSelect.appendChild(Object.assign(document.createElement('option'), { value: name, textContent: labels[`split.connector.${name}`] || name }))
}
connectorSelect.dataset.tip = labels['split.connectorTip'] || 'How the parts are joined'
connectorSelect.addEventListener('change', () => setSplitConnector(connectorSelect.value))
/** Verbindung wählen (wie die Auswahl im Feld; auch für Screenshots). */
function setSplitConnector(name) {
  split.connector = name
  connectorSelect.value = name
  settings.splitConnector = name
  store()
  updateSplitMarkers()
}
const addCutButton = splitPanel.querySelector('.add')
const plusIcon = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"><path d="M8 3v10M3 8h10"/></svg>'
const minusIcon = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"><path d="M3 8h10"/></svg>'
// + setzt an der Stelle des Reglers einen Schnitt, auf einem Schnitt entfernt − ihn wieder
addCutButton.addEventListener('click', () => toggleSplitCut())
/** Wie + bzw. −: Schnitt am Regler setzen oder, wenn dort schon einer ist, entfernen. */
function toggleSplitCut() {
  const here = keptCutHere()
  if (here) {
    split.cuts.splice(split.cuts.indexOf(here), 1)
  } else {
    const cut = split.current?.key === sectionKey() && split.current.cut ? split.current.cut : currentCut()
    if (cut) split.cuts.push(cut)
  }
  updateSplitMarkers()
}
const clearCutsButton = splitPanel.querySelector('.clear')
clearCutsButton.innerHTML = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg>'
clearCutsButton.dataset.tip = labels['split.clearCuts'] || 'Remove all cuts'
clearCutsButton.addEventListener('click', () => { split.cuts = []; split.current = null; scheduleSplitPreview(); updateSplitMarkers() })
const proposeButton = splitPanel.querySelector('.propose')
proposeButton.textContent = labels['split.propose'] || 'Cuts for the print bed'
proposeButton.dataset.tip = labels['split.proposeTip'] || 'Cut the model so that every part fits on the print bed'
proposeButton.addEventListener('click', proposeBedCuts)

// cuts: gesetzte Schnitte (lila). Ohne sie ist die Stelle des Reglers der Schnitt (blau, current).
const split = { enabled: false, cuts: [], connector: settings.splitConnector || 'pins', current: null, timer: null, markers: null, drag: null }
connectorSelect.value = split.connector

/** Wie ein Klick auf die Schere: die gesetzten Schnitte (oder der am Regler) samt Stiften an das Plugin schicken. */
function requestSplit() {
  const request = computeSplit()
  if (request) host.send({ type: 'split', ...request })
}

/** Das Plugin bietet „Hier teilen“ an (Vorschau einer .scad oder Netzdatei, die OpenSCAD importieren kann). */
function setSplit(enabled) {
  split.enabled = !!enabled
  splitButton.hidden = !enabled
  updateSplitPanel()
  scheduleSplitPreview()
}

/** Dreiecke des Modells in Koordinaten der Datei (für Schnitt und Stifte), gemerkt bis sich das Modell ändert. */
let fileTrisCache = null
function fileTriangles() {
  if (!model) return null
  const key = `${loadId}:${modelVersion}`
  if (fileTrisCache?.key === key) return fileTrisCache
  model.updateMatrixWorld(true)
  const toFile = model.matrixWorld.clone().invert()
  const tris = []
  const p = new Vector3()
  const matrix = new Matrix4()
  model.traverse((child) => {
    if (!child.isMesh || !child.visible) return
    const position = child.geometry.attributes.position
    if (!position) return
    const index = child.geometry.index
    const count = index ? index.count : position.count
    matrix.multiplyMatrices(toFile, child.matrixWorld)
    for (let i = 0; i < count; i++) {
      p.fromBufferAttribute(position, index ? index.getX(i) : i).applyMatrix4(matrix)
      tris.push(p.x, p.y, p.z)
    }
  })
  if (!tris.length) return null
  const min = [Infinity, Infinity, Infinity]
  const max = [-Infinity, -Infinity, -Infinity]
  for (let i = 0; i < tris.length; i++) {
    const k = i % 3
    if (tris[i] < min[k]) min[k] = tris[i]
    if (tris[i] > max[k]) max[k] = tris[i]
  }
  fileTrisCache = { key, tris, min, max, toFile }
  return fileTrisCache
}

/**
 * Schnitt an [value] quer zur Achse [axis] der Datei: Stifte in der Schnittfläche (Durchmesser 5 mm, bei zu wenig Platz
 * kleiner), Länge höchstens das Anderthalbfache der dünneren Hälfte. Mit den Strecken der Schnittfläche für Klicks.
 */
function cutAt(axis, value) {
  const data = fileTriangles()
  if (!data) return null
  const { tris, min, max } = data
  const segments = sectionSegments(tris, axis, value)
  const depth = Math.min(value - min[axis], max[axis] - value)
  let pins = []
  let pinD = 5
  let pinLength = 0
  for (const d of [5, 4, 3, 2]) {
    const length = Math.floor(Math.min(4 * d, 1.5 * depth) * 2) / 2
    if (length < d) continue
    const placed = placePins(segments, d)
    if (placed.pins.length) { pins = placed.pins; pinD = d; pinLength = length; break }
  }
  if (!pins.length) pinLength = Math.max(Math.floor(Math.min(20, 1.5 * depth) * 2) / 2, 2)
  return { axis, value: Math.round(value * 1000) / 1000, pins, pinD, pinLength, segments }
}

/** Schnitt an der Stelle des Reglers in Koordinaten der Datei (die Ebene bleibt achsparallel). */
function currentCut() {
  if (!model || !section.on) return null
  return cutAt('xyz'.indexOf(section.fileAxis), sectionFileValue())
}

const keptCutsOnAxis = () => split.cuts.filter((cut) => cut.axis === 'xyz'.indexOf(section.fileAxis))
/** Gesetzter Schnitt, auf dem der Regler gerade steht. */
const keptCutHere = () => section.on ? keptCutsOnAxis().find((cut) => Math.abs(cut.value - sectionFileValue()) < 0.01) : undefined
/** Schnitt, dessen Stifte sich gerade bearbeiten lassen: der gesetzte am Regler, ohne gesetzte der am Regler. */
function activeCut() {
  if (!split.enabled || !section.on) return null
  const here = keptCutHere()
  if (here) return here
  if (split.cuts.length) return null
  return split.current?.key === sectionKey() ? split.current.cut : null
}

/**
 * Anfrage für „Hier teilen“: die gesetzten Schnitte, ohne sie der am Regler; Verbindung und Ausdehnung.
 * Die Felder des ersten Schnitts stehen zusätzlich oben (Format bis 1.8).
 */
function computeSplit() {
  const data = fileTriangles()
  if (!data || !section.on) return null
  const cuts = split.cuts.length ? [...split.cuts] : [split.current?.key === sectionKey() && split.current.cut ? split.current.cut : currentCut()].filter(Boolean)
  if (!cuts.length) return null
  const strip = ({ axis, value, pins, pinD, pinLength }) => ({ axis, value, pins, pinD, pinLength })
  const first = strip(cuts[0])
  return { ...first, min: data.min, max: data.max, cuts: cuts.map(strip), connector: split.connector }
}

const sectionKey = () => `${loadId}:${modelVersion}:${section.axis}:${section.value}`

/** Stifte des Schnitts am Regler neu suchen, sobald der Regler ruht (nur solange keine Schnitte gesetzt sind). */
function scheduleSplitPreview() {
  clearTimeout(split.timer)
  if (!split.enabled || !section.on || !model) { removeSplitMarkers(); return }
  split.timer = setTimeout(() => {
    if (!split.cuts.length && split.current?.key !== sectionKey()) split.current = { key: sectionKey(), cut: currentCut() }
    updateSplitMarkers()
  }, 150)
}

function updateSplitPanel() {
  splitPanel.hidden = !(split.enabled && section.on && hasModel)
  const count = split.cuts.length
  splitPanel.querySelector('.cuts').textContent = count ? (labels['split.cuts'] || 'Cuts: {0}').replace('{0}', String(count)) : ''
  clearCutsButton.hidden = !count
  const here = keptCutHere()
  addCutButton.innerHTML = here ? minusIcon : plusIcon
  addCutButton.dataset.tip = here ? (labels['split.removeCut'] || 'Remove this cut') : (labels['split.addCut'] || 'Add a cut here, then move the slider to the next one')
  splitButton.dataset.tip = count
    ? (labels['section.splitCuts'] || 'Split at the {0} cuts: new .scad file with the parts and their connectors').replace('{0}', String(count))
    : (labels['section.split'] || 'Split here: new .scad file with the parts and their connectors')
  const size = hasModel ? bounds.getSize(new Vector3()) : null
  proposeButton.hidden = !(bed?.enabled && size && (size.x > bed.width || size.y > bed.depth || size.z > bed.height))
  const dovetail = split.connector === 'dovetail'
  splitPanel.querySelector('.hint').textContent = activeCut()
    ? (dovetail ? labels['split.editHintDovetail'] || 'Drag a dovetail to move it, click it to remove it, click the cut face to add one'
      : labels['split.editHint'] || 'Drag a pin to move it, click it to remove it, click the cut face to add one')
    : (labels['split.viewHint'] || 'Move the slider onto a cut (purple) to edit it, or add another cut here with +')
}

function removeSplitMarkers() {
  if (!split.markers) return
  scene.remove(split.markers)
  disposeGroup(split.markers)
  split.markers = null
  requestRender()
}

const DOVETAIL_ANGLE = 15
const dovetailWidth = (cut) => Math.max(6, 2 * cut.pinD)
const dovetailDepth = (cut) => Math.min(8, Math.max(3, cut.pinLength / 2))

/** Schwalbenschwänze eines Schnitts wie in der geteilten Datei: an den u-Werten der Stifte, zu nahe beieinander nur einmal. */
function dovetailsOf(cut) {
  const width = dovetailWidth(cut)
  const tails = []
  const order = cut.pins.map((pin, index) => ({ u: pin[0], index })).sort((a, b) => a.u - b.u)
  for (const { u, index } of order) {
    const tail = tails.find((t) => Math.abs(t.u - u) < width * 1.5)
    if (tail) tail.indices.push(index)
    else tails.push({ u, indices: [index] })
  }
  return tails
}

/**
 * Verbindungen der Schnitte in der Szene: lose Stifte und Filament quer durch die Ebene, Zapfen auf der oberen Seite,
 * Schwalbenschwänze als Keil quer über die Schnittfläche. Gesetzte Schnitte lila mit Umriss, der am Regler blau.
 */
function updateSplitMarkers() {
  removeSplitMarkers()
  updateSplitPanel()
  const data = fileTriangles()
  if (!split.enabled || !section.on || !data) return
  const group = new Group()
  const toScene = model.matrixWorld
  const active = activeCut()
  const cuts = split.cuts.length ? split.cuts.map((cut) => ({ cut, kept: true })) : (split.current?.cut ? [{ cut: split.current.cut, kept: false }] : [])
  for (const { cut, kept: isKept } of cuts) {
    const [ua, va] = [0, 1, 2].filter((a) => a !== cut.axis)
    const color = isKept ? (cut === active ? '#a68cff' : '#8c6dff') : '#3d8bff'
    const material = new MeshBasicMaterial({ color, depthTest: false, transparent: true, opacity: cut === active ? 0.85 : 0.55 })
    const normal = new Vector3().setComponent(cut.axis, 1).transformDirection(toScene)
    const at = (a, u, v) => new Vector3().setComponent(cut.axis, cut.value + a).setComponent(ua, u).setComponent(va, v).applyMatrix4(toScene)
    if (split.connector === 'dovetail') {
      const width = dovetailWidth(cut), depth = dovetailDepth(cut)
      const flare = depth * Math.tan(DOVETAIL_ANGLE * Math.PI / 180)
      for (const tail of dovetailsOf(cut)) {
        const spans = intervalsAlong(cut.segments, tail.u)
        for (const [v0, v1] of spans) {
          // Keil: an der Schnittfläche [width] breit, in der Tiefe breiter (hält beim Einschieben)
          const outline = [[0, -width / 2], [depth, -width / 2 - flare], [depth, width / 2 + flare], [0, width / 2]]
          const corners = []
          for (const v of [v0, v1]) for (const [a, w] of outline) corners.push(at(a, tail.u + w, v))
          const geometry = new BufferGeometry().setFromPoints(corners)
          geometry.setIndex([0, 1, 2, 0, 2, 3, 4, 6, 5, 4, 7, 6, 0, 4, 5, 0, 5, 1, 1, 5, 6, 1, 6, 2, 2, 6, 7, 2, 7, 3, 3, 7, 4, 3, 4, 0])
          const wedge = new Mesh(geometry, new MeshBasicMaterial({ color, depthTest: false, transparent: true, opacity: material.opacity, side: DoubleSide }))
          wedge.renderOrder = 12
          wedge.userData.pin = { cut, indices: tail.indices, dovetail: true }
          group.add(wedge)
        }
      }
    } else {
      const filament = split.connector === 'filament'
      const d = filament ? 1.75 : cut.pinD
      // Länge wie in der geteilten Datei: Stift ganz, Filament 12 mm, Zapfen die halbe Stiftlänge nach oben
      const length = filament ? 12 : split.connector === 'pegs' ? cut.pinLength / 2 : cut.pinLength
      const shift = split.connector === 'pegs' ? length / 2 : 0
      for (const [index, [u, v]] of cut.pins.entries()) {
        const pin = new Mesh(new CylinderGeometry(d / 2, d / 2, Math.max(length, 0.4), 24), material)
        pin.quaternion.setFromUnitVectors(new Vector3(0, 1, 0), normal)
        pin.position.copy(at(shift, u, v))
        pin.renderOrder = 12
        pin.userData.pin = { cut, indices: [index] }
        group.add(pin)
      }
    }
    if (isKept) {
      const lo = [...data.min], hi = [...data.max]
      const corners = [[lo[ua], lo[va]], [hi[ua], lo[va]], [hi[ua], hi[va]], [lo[ua], hi[va]], [lo[ua], lo[va]]].map(([u, v]) => at(0, u, v))
      const outline = new Line(new BufferGeometry().setFromPoints(corners), new LineBasicMaterial({ color, depthTest: false }))
      outline.renderOrder = 12
      group.add(outline)
    }
  }
  split.markers = group
  scene.add(group)
  requestRender()
}

/** Stelle in der Schnittebene unter dem Zeiger als (u, v) in Koordinaten der Datei, oder null. */
function cutPointAt(event, cut) {
  const rect = renderer.domElement.getBoundingClientRect()
  raycaster.setFromCamera(new Vector2(((event.clientX - rect.left) / rect.width) * 2 - 1, -((event.clientY - rect.top) / rect.height) * 2 + 1), camera)
  const point = raycaster.ray.intersectPlane(clipPlane, new Vector3())
  if (!point) return null
  const filePoint = point.applyMatrix4(fileTriangles().toFile)
  const [ua, va] = [0, 1, 2].filter((a) => a !== cut.axis)
  return [filePoint.getComponent(ua), filePoint.getComponent(va)]
}

/** Verbindung des bearbeitbaren Schnitts unter dem Zeiger. */
function connectorAt(event) {
  const cut = activeCut()
  if (!cut || !split.markers) return null
  const rect = renderer.domElement.getBoundingClientRect()
  raycaster.setFromCamera(new Vector2(((event.clientX - rect.left) / rect.width) * 2 - 1, -((event.clientY - rect.top) / rect.height) * 2 + 1), camera)
  const hit = raycaster.intersectObject(split.markers, true).find((h) => h.object.userData.pin?.cut === cut)
  return hit ? hit.object.userData.pin : null
}

/** Darf an (u, v) ein Stift (bzw. ein Schwalbenschwanz) sitzen? */
function connectorFits(cut, u, v) {
  if (split.connector === 'dovetail') return intervalsAlong(cut.segments, u).length > 0
  const d = split.connector === 'filament' ? 1.75 : cut.pinD
  return inside(cut.segments, u, v) && distanceToSegments(cut.segments, u, v) >= d / 2 + 0.8
}

/** Klick in die Schnittfläche beim Teilen: Stift (bzw. Schwalbenschwanz) dort setzen. Gibt true zurück, wenn behandelt. */
function editPins(event) {
  const cut = activeCut()
  if (!cut) return false
  const point = cutPointAt(event, cut)
  if (!point) return false
  const [u, v] = point
  if (split.connector !== 'dovetail' && !inside(cut.segments, u, v)) return false
  if (!connectorFits(cut, u, v)) return true
  cut.pins.push([Math.round(u * 100) / 100, Math.round(v * 100) / 100])
  updateSplitMarkers()
  return true
}

// Stift ziehen verschiebt ihn, Klick ohne Ziehen entfernt ihn. Vor OrbitControls (capture), damit die Ansicht stillhält.
renderer.domElement.addEventListener('pointerdown', (event) => {
  if (event.button !== 0 || measure.on || layFlat.on || faceText.on) return
  const connector = connectorAt(event)
  if (!connector) return
  event.stopImmediatePropagation()
  event.preventDefault()
  pointerDown = null
  renderer.domElement.setPointerCapture(event.pointerId)
  split.drag = { connector, x: event.clientX, y: event.clientY, moved: false, start: connector.indices.map((i) => [...connector.cut.pins[i]]) }
}, { capture: true })
renderer.domElement.addEventListener('pointermove', (event) => {
  const drag = split.drag
  if (!drag) {
    if (split.markers && activeCut() && !measure.on && !faceText.on) renderer.domElement.style.cursor = connectorAt(event) ? 'grab' : ''
    return
  }
  if (!drag.moved && Math.hypot(event.clientX - drag.x, event.clientY - drag.y) <= 4) return
  drag.moved = true
  renderer.domElement.style.cursor = 'grabbing'
  const { cut, indices, dovetail } = drag.connector
  const point = cutPointAt(event, cut)
  if (!point) return
  const [u, v] = point.map((value) => Math.round(value * 100) / 100)
  if (!connectorFits(cut, u, v)) return
  if (dovetail) {
    for (const i of indices) cut.pins[i] = [u, cut.pins[i][1]]
  } else {
    cut.pins[indices[0]] = [u, v]
  }
  updateSplitMarkers()
})
const endPinDrag = (event) => {
  const drag = split.drag
  if (!drag) return
  split.drag = null
  renderer.domElement.style.cursor = ''
  if (renderer.domElement.hasPointerCapture(event.pointerId)) renderer.domElement.releasePointerCapture(event.pointerId)
  if (!drag.moved && event.type === 'pointerup') {
    const { cut, indices } = drag.connector
    for (const i of [...indices].sort((a, b) => b - a)) cut.pins.splice(i, 1)
    updateSplitMarkers()
  }
}
renderer.domElement.addEventListener('pointerup', endPinDrag)
renderer.domElement.addEventListener('pointercancel', endPinDrag)

/** Schnitte vorschlagen, damit jedes Teil aufs Bett passt; die Schnittansicht springt zum ersten. */
function proposeBedCuts() {
  const data = fileTriangles()
  if (!data || !bed) return
  const proposals = proposeCuts(data.min, data.max, [bed.width, bed.depth, bed.height])
  split.cuts = proposals.map(({ axis, value }) => cutAt(axis, value)).filter(Boolean)
  if (split.cuts.length) {
    const first = split.cuts[0]
    section.fileAxis = 'xyz'[first.axis]
    section.axis = sceneAxisOf(section.fileAxis)
    setSectionFileValue(first.value)
  }
  updateSplitMarkers()
}

sectionSlider.addEventListener('input', () => {
  section.fraction = Number(sectionSlider.value) / 1000
  // Nahe an einem behaltenen Schnitt einrasten (dort lassen sich seine Stifte bearbeiten)
  const [min, max] = sectionLimits()
  const near = keptCutsOnAxis().map((cut) => sectionSceneValue(cut.value))
    .find((value) => max > min && Math.abs((value - min) / (max - min) - section.fraction) < 0.008)
  if (near !== undefined) {
    section.fraction = (near - min) / (max - min)
    updateSectionRange(near)
  } else {
    updateSectionRange()
  }
  applySection()
})

// --- Animation ($t): Leiste oben links, das Plugin rechnet je Schritt (setAnimation) ---

const animationPanel = document.createElement('div')
animationPanel.className = 'animation-panel'
animationPanel.hidden = true
animationPanel.innerHTML = `
  <button type="button" class="play"></button>
  <input type="range" min="0" step="1">
  <span class="value"></span>
  <input type="number" class="steps" min="2" max="360">`
document.body.appendChild(animationPanel)
const animationSlider = animationPanel.querySelector('input[type=range]')
const animationSteps = animationPanel.querySelector('.steps')
animationSteps.dataset.tip = labels['animation.steps'] || 'Steps'
let timeAnimation = null
const playIcon = '<svg viewBox="0 0 16 16" fill="currentColor"><path d="M4.5 2.8v10.4L13 8z"/></svg>'
const pauseIcon = '<svg viewBox="0 0 16 16" fill="currentColor"><rect x="4" y="3" width="2.6" height="10" rx=".6"/><rect x="9.4" y="3" width="2.6" height="10" rx=".6"/></svg>'
animationPanel.querySelector('.play').addEventListener('click', () => {
  if (timeAnimation) host.send({ type: 'animation', action: timeAnimation.playing ? 'pause' : 'play' })
})
animationSlider.addEventListener('input', () => {
  updateAnimationValue(Number(animationSlider.value))
  host.send({ type: 'animation', action: 'frame', value: Number(animationSlider.value) })
})
animationSteps.addEventListener('change', () => host.send({ type: 'animation', action: 'steps', value: Number(animationSteps.value) }))

function updateAnimationValue(frame) {
  const t = frame / timeAnimation.steps
  animationPanel.querySelector('.value').textContent = `$t = ${t.toLocaleString(init.locale || undefined, { minimumFractionDigits: 2, maximumFractionDigits: 3 })}`
}

/** null blendet die Leiste aus, sonst { frame, steps, playing }. */
function setAnimation(state) {
  timeAnimation = state
  animationPanel.hidden = !state
  if (state?.playing && measure.on) toggleMeasure()
  updateToolbar()
  if (!state) return
  animationSlider.max = String(state.steps - 1)
  animationSlider.value = String(state.frame)
  if (document.activeElement !== animationSteps) animationSteps.value = String(state.steps)
  const play = animationPanel.querySelector('.play')
  // Nur bei Wechsel ersetzen: Beim Abspielen kommt jedes Bild hier vorbei, ein ausgetauschtes Symbol unter dem Zeiger
  // verschluckt sonst den Klick (Element zwischen Drücken und Loslassen ersetzt)
  if (play.dataset.state !== String(state.playing)) {
    play.dataset.state = String(state.playing)
    play.innerHTML = state.playing ? pauseIcon : playIcon
  }
  play.dataset.tip = state.playing ? (labels['animation.pause'] || 'Pause') : (labels['animation.play'] || 'Play')
  updateAnimationValue(state.frame)
}

function sectionLimits() {
  if (!hasModel) return [0, 1]
  return [bounds.min[section.axis], bounds.max[section.axis]]
}

/** Ebene aus fraction (oder genau [exact] in der Szene) berechnen, Regler, Zahl und Achsenknöpfe nachziehen. */
function updateSectionRange(exact) {
  section.axis = sceneAxisOf(section.fileAxis)
  const [min, max] = sectionLimits()
  section.value = exact ?? min + (max - min) * section.fraction
  sectionSlider.value = String(Math.round(section.fraction * 1000))
  sectionPanel.querySelector('.axis-name').textContent = section.fileAxis
  if (document.activeElement !== sectionNumber) sectionNumber.value = String(Math.round(sectionFileValue() * 100) / 100)
  for (const button of sectionPanel.querySelectorAll('[data-axis]')) button.classList.toggle('on', button.dataset.axis === section.fileAxis)
}

function toggleSection() {
  section.on = !section.on
  sectionPanel.hidden = !section.on
  updateSectionRange()
  applySection()
  if (edges) rebuildEdges()
  updateToolbar()
}

function forEachMaterial(object, action) {
  object?.traverse((child) => {
    if (!child.isMesh) return
    for (const material of Array.isArray(child.material) ? child.material : [child.material]) action(material)
  })
}

/** Ebene setzen: sichtbar bleibt die Seite unterhalb des Werts (bzw. oberhalb mit flip). */
function applySection() {
  const normal = new Vector3(section.axis === 'x' ? 1 : 0, section.axis === 'y' ? 1 : 0, section.axis === 'z' ? 1 : 0)
  if (!section.flip) normal.negate()
  clipPlane.set(normal, section.flip ? -section.value : section.value)
  const planes = section.on ? [clipPlane] : null
  // Im Schnitt nur Vorderseiten zeichnen, die Rückseiten übernehmen die Deckel
  forEachMaterial(model, (material) => {
    material.clippingPlanes = planes
    material.side = section.on ? FrontSide : DoubleSide
    material.needsUpdate = true
  })
  forEachMaterial(overlay, (material) => { material.clippingPlanes = planes; material.needsUpdate = true })
  forEachMaterial(caretOverlay, (material) => { material.clippingPlanes = planes; material.needsUpdate = true })
  printOverlay?.traverse((child) => { if (child.material) { child.material.clippingPlanes = planes; child.material.needsUpdate = true } })
  edges?.traverse((child) => { if (child.material) { child.material.clippingPlanes = planes; child.material.needsUpdate = true } })
  if (section.on && !caps) buildCaps()
  if (!section.on) removeCaps()
  scheduleSplitPreview()
  updateSplitPanel()
  requestRender()
}

function buildCaps() {
  if (!model) return
  caps = new Group()
  const material = new MeshBasicMaterial({ color: theme.dark ? '#5c606a' : '#8c909c', side: BackSide, clippingPlanes: [clipPlane] })
  // Schnittfläche schraffiert (45°, in Bildschirm-Pixeln - gleich dicht bei jedem Zoom), wie in einer Schnittzeichnung
  const spacing = (8 * renderer.getPixelRatio()).toFixed(1)
  const line = (1.2 * renderer.getPixelRatio()).toFixed(1)
  const stripe = theme.dark ? 'vec3(0.25, 0.26, 0.29)' : 'vec3(0.38, 0.39, 0.43)'
  material.onBeforeCompile = (shader) => {
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <dithering_fragment>',
      `#include <dithering_fragment>
      if (mod(gl_FragCoord.x + gl_FragCoord.y, ${spacing}) < ${line}) gl_FragColor.rgb = ${stripe};`,
    )
  }
  material.customProgramCacheKey = () => `cap-hatch-${spacing}-${theme.dark}`
  model.updateMatrixWorld(true)
  model.traverse((child) => {
    if (!child.isMesh) return
    const cap = new Mesh(child.geometry, material)
    cap.matrixAutoUpdate = false
    cap.matrix.copy(child.matrixWorld)
    caps.add(cap)
  })
  scene.add(caps)
}

function removeCaps() {
  if (!caps) return
  scene.remove(caps)
  caps.children[0]?.material.dispose()
  caps = null
}

function rebuildCaps() {
  if (!caps) return
  removeCaps()
  buildCaps()
}

// --- Status, leere Ansicht, Meldungen ---

// --- Druckprüfung: Überhänge, offene Kanten, Auflage auf dem Bett, Volumen und Gewicht ---

// Dichte in g/cm³ (übliche Herstellerangaben)
const MATERIALS = { PLA: 1.24, PETG: 1.27, ABS: 1.04, ASA: 1.07, TPU: 1.21, PA: 1.14, PC: 1.2 }
const FILAMENT_AREA = Math.PI * 0.875 ** 2   // 1,75 mm
const OVERHANG_COLOR = '#e5484d'
const CONTACT_COLOR = '#30a46c'
const THIN_COLOR = '#8e4ec6'
const ISLAND_COLOR = '#f76b15'
const print = { on: false, result: null, timer: null, orientations: null }
// Was das Plugin mit Ergebnissen der Prüfung anfangen kann: Stützsäulen einfügen (.scad), Lage ändern ('scad' oder 'mesh')
let printActions = { pillars: false, orient: null }

/** Das Plugin bietet Stützsäulen und das Drehen in eine Lage an ({ pillars, orient }). */
function setPrintActions(next) {
  printActions = { pillars: !!next?.pillars, orient: next?.orient || null }
  if (print.on) renderPrintPanel()
}
let printOverlay = null

const printPanel = document.createElement('div')
printPanel.className = 'print-panel'
printPanel.hidden = true
rightStack.appendChild(printPanel)

/** Druckprüfung von außen ein- oder ausschalten (Screenshot-Helfer). */
function setPrint(on) {
  if (print.on !== !!on) togglePrint()
}

function togglePrint() {
  print.on = !print.on
  printPanel.hidden = !print.on
  if (print.on) refreshPrintCheck()
  else removePrintOverlay()
  updateToolbar()
  requestRender()
}

function removePrintOverlay() {
  if (!printOverlay) return
  scene.remove(printOverlay)
  printOverlay.traverse((child) => { child.geometry?.dispose(); child.material?.dispose() })
  printOverlay = null
}

/** Nach einem neuen Modell, anderer Achse oder ausgeblendeten Teilen neu prüfen (gebündelt, große Modelle brauchen etwas). */
function refreshPrintCheck() {
  if (!print.on) return
  clearTimeout(print.timer)
  print.timer = setTimeout(runPrintCheck, 0)
}

/** Ein flaches Modell (SVG) oder eine Punktwolke (PLY ohne Flächen) hat nichts zu drucken. */
const modelIsFlat = () => !hasModel || bounds.max.z - bounds.min.z < 1e-9 || triangleCount(model) === 0

function runPrintCheck() {
  removePrintOverlay()
  print.orientations = null
  print.result = model && !modelIsFlat() ? analyzePrint(model, Number(settings.printAngle) || 45, Number(settings.printMinWall) || 0) : null
  if (print.result) {
    printOverlay = buildPrintOverlay(print.result)
    scene.add(printOverlay)
    applySection()
  }
  renderPrintPanel()
  requestRender()
}

/**
 * Dreiecke aller sichtbaren Teile in Szenen-Koordinaten (Z oben, nach der Achse der Datei gedreht). Kanten zählen über
 * alle Meshes zusammen: Der 3MF-Loader teilt ein Objekt je Farbe/Material in mehrere Meshes, deren Grenzen sonst als offene
 * Kanten gälten (OpenSCAD-Vorschau, 2026-11-19).
 */
function analyzePrint(object, angle, minWall = 0) {
  object.updateMatrixWorld(true)
  const minZ = bounds.min.z
  const size = bounds.getSize(new Vector3()).length()
  const flatEps = Math.max(size * 1e-6, 1e-6)
  const sinAngle = Math.sin(angle * Math.PI / 180)
  const overhang = []
  const contact = []
  const openEdges = []
  let volume = 0
  let overhangArea = 0
  let contactArea = 0
  let open = 0
  let nonManifold = 0
  // Für die Wanddicke: alle Dreiecke mit ihrer Normalen
  const tris = []
  const normals = []
  const a = new Vector3(), b = new Vector3(), c = new Vector3(), ab = new Vector3(), ac = new Vector3(), n = new Vector3()
  // Gleiche Punkte zusammenfassen (STL wiederholt jeden Punkt je Dreieck)
  const quantum = Math.max(size * 1e-7, 1e-7)
  const ids = new Map()
  const id = (v) => {
    const key = `${Math.round(v.x / quantum)},${Math.round(v.y / quantum)},${Math.round(v.z / quantum)}`
    let value = ids.get(key)
    if (value === undefined) { value = ids.size; ids.set(key, value) }
    return value
  }
  const edgeUses = new Map()
  const edgeEnds = new Map()
  const addEdge = (i, j, p, q) => {
    if (i === j) return
    const key = i < j ? i * 67108864 + j : j * 67108864 + i
    edgeUses.set(key, (edgeUses.get(key) || 0) + 1)
    if (!edgeEnds.has(key)) edgeEnds.set(key, [p.x, p.y, p.z, q.x, q.y, q.z])
  }
  object.traverse((child) => {
    if (!child.isMesh || !child.visible) return
    const position = child.geometry.attributes.position
    if (!position) return
    const index = child.geometry.index
    const count = index ? index.count : position.count
    const matrix = child.matrixWorld
    // Spiegelnde Transformation dreht die Umlaufrichtung - Volumen dann mit umgekehrtem Vorzeichen
    const sign = matrix.determinant() < 0 ? -1 : 1
    for (let t = 0; t + 2 < count; t += 3) {
      const ia = index ? index.getX(t) : t, ib = index ? index.getX(t + 1) : t + 1, ic = index ? index.getX(t + 2) : t + 2
      a.fromBufferAttribute(position, ia).applyMatrix4(matrix)
      b.fromBufferAttribute(position, ib).applyMatrix4(matrix)
      c.fromBufferAttribute(position, ic).applyMatrix4(matrix)
      volume += sign * a.dot(ab.copy(b).cross(c)) / 6
      n.crossVectors(ab.subVectors(b, a), ac.subVectors(c, a))
      const doubleArea = n.length()
      if (doubleArea > 0) {
        n.divideScalar(doubleArea)
        if (sign < 0) n.negate()
        const area = doubleArea / 2
        tris.push(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z)
        if (minWall > 0) normals.push(n.x, n.y, n.z)
        const onBed = Math.max(a.z, b.z, c.z) - minZ < flatEps
        if (onBed && n.z < -0.99) {
          contactArea += area
          contact.push(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z)
        } else if (!onBed && -n.z > sinAngle) {
          overhangArea += area
          overhang.push(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z)
        }
      }
      const pa = id(a), pb = id(b), pc = id(c)
      addEdge(pa, pb, a, b)
      addEdge(pb, pc, b, c)
      addEdge(pc, pa, c, a)
    }
  })
  for (const [key, uses] of edgeUses) {
    if (uses === 2) continue
    if (uses === 1) open++
    else nonManifold++
    openEdges.push(...edgeEnds.get(key))
  }
  // Zu dünne Wände (nur bei geschlossener Oberfläche sinnvoll; offene Netze haben kein Innen)
  const thin = []
  let thinArea = 0
  if (minWall > 0 && tris.length) {
    const found = findThinWalls(tris, normals, minWall)
    thinArea = found.area
    for (const t of found.thin) for (let k = 0; k < 9; k++) thin.push(tris[t * 9 + k])
  }
  const islands = findIslands(tris, minZ, size)
  return { volume: Math.abs(volume), overhangArea, contactArea, open, nonManifold, overhang, contact, openEdges, angle, thin, thinArea, minWall, islands, tris, minZ }
}

function buildPrintOverlay(result) {
  const group = new Group()
  const surface = (positions, color, offset = -2) => {
    if (!positions.length) return
    const geometry = new BufferGeometry()
    geometry.setAttribute('position', new Float32BufferAttribute(positions, 3))
    geometry.computeVertexNormals()
    // Knapp vor dem Modell zeichnen, damit die Fläche nicht flimmert
    const material = new MeshPhongMaterial({ color, flatShading: true, side: DoubleSide, polygonOffset: true, polygonOffsetFactor: offset, polygonOffsetUnits: offset })
    group.add(new Mesh(geometry, material))
  }
  surface(result.overhang, OVERHANG_COLOR)
  surface(result.contact, CONTACT_COLOR)
  // Dünne Wände über den Überhängen (eine Stelle kann beides sein, die dünne Wand ist das größere Problem)
  surface(result.thin, THIN_COLOR, -4)
  // Inseln: Kugel an der Unterseite und eine Linie bis aufs Bett (dort fehlt die Stütze)
  if (result.islands.length) {
    const material = new MeshBasicMaterial({ color: ISLAND_COLOR, depthTest: false, transparent: true, opacity: 0.9 })
    const points = []
    const size = bounds.getSize(new Vector3()).length()
    for (const island of result.islands) {
      const marker = new Mesh(new SphereGeometry(Math.max(size * 0.006, Math.min(island.r, size * 0.02)), 16, 12), material)
      marker.position.set(island.x, island.y, island.z)
      marker.renderOrder = 11
      group.add(marker)
      points.push(island.x, island.y, island.z, island.x, island.y, result.minZ)
    }
    const geometry = new BufferGeometry()
    geometry.setAttribute('position', new Float32BufferAttribute(points, 3))
    const lines = new LineSegments(geometry, new LineBasicMaterial({ color: ISLAND_COLOR, depthTest: false }))
    lines.renderOrder = 11
    group.add(lines)
  }
  if (result.openEdges.length) {
    const geometry = new BufferGeometry()
    geometry.setAttribute('position', new Float32BufferAttribute(result.openEdges, 3))
    // Auch durch das Modell hindurch sichtbar - sonst findet man Lücken auf der Rückseite nicht
    const lines = new LineSegments(geometry, new LineBasicMaterial({ color: OVERHANG_COLOR, depthTest: false }))
    lines.renderOrder = 10
    group.add(lines)
  }
  return group
}

function renderPrintPanel() {
  printPanel.textContent = ''
  const head = document.createElement('div')
  head.className = 'print-head'
  head.appendChild(Object.assign(document.createElement('span'), { textContent: labels['print.title'] || 'Print check' }))
  head.appendChild(iconButton('close', labels['close'] || 'Close', togglePrint))
  printPanel.appendChild(head)
  const result = print.result
  if (!result) {
    printPanel.appendChild(Object.assign(document.createElement('div'), { className: 'print-row muted', textContent: labels['tool.print.none'] || 'Only for 3D models' }))
    return
  }
  const locale = init.locale || undefined
  const number = (value, digits = 1) => value.toLocaleString(locale, { maximumFractionDigits: digits })
  const area = (mm2) => mm2 <= 0 ? (labels['print.none'] || 'none') : mm2 < 100 ? `${number(mm2, 1)} mm²` : `${number(mm2 / 100, 2)} cm²`
  const row = (swatch, html, tip) => {
    const element = document.createElement('div')
    element.className = 'print-row'
    if (tip) element.dataset.tip = tip
    if (swatch) element.appendChild(Object.assign(document.createElement('span'), { className: 'print-swatch' })).style.background = swatch
    else element.appendChild(Object.assign(document.createElement('span'), { className: 'print-swatch none' }))
    const text = document.createElement('span')
    text.innerHTML = html
    element.appendChild(text)
    printPanel.appendChild(element)
    return element
  }
  const format = (key, fallback, ...values) => values.reduce((text, value, i) => text.replace(`{${i}}`, value), labels[key] || fallback)
  const escape = (text) => String(text).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]))

  // Überhänge mit einstellbarem Winkel
  const overhangRow = row(OVERHANG_COLOR, '', labels['print.overhangTip'])
  const overhangText = overhangRow.lastChild
  const parts = (labels['print.overhang'] || 'Overhangs over {0}°: {1}').split(/(\{[01]\})/)
  for (const part of parts) {
    if (part === '{0}') {
      const input = Object.assign(document.createElement('input'), { type: 'number', min: '10', max: '80', step: '5', value: String(result.angle), className: 'print-angle' })
      input.addEventListener('change', () => {
        const value = Math.min(80, Math.max(10, Number(input.value) || 45))
        settings.printAngle = value
        store()
        runPrintCheck()
      })
      overhangText.appendChild(input)
    } else if (part === '{1}') {
      overhangText.appendChild(document.createTextNode(area(result.overhangArea)))
    } else {
      overhangText.appendChild(document.createTextNode(part))
    }
  }
  row(CONTACT_COLOR, escape(format('print.contact', 'On the bed: {0}', area(result.contactArea))), labels['print.contactTip'])

  // Dünne Wände mit einstellbarer Mindestdicke (0 = aus)
  const thinRow = row(THIN_COLOR, '', labels['print.thinTip'])
  if (result.thinArea > 0) thinRow.classList.add('problem')
  const thinText = thinRow.lastChild
  for (const part of (labels['print.thin'] || 'Walls under {0} mm: {1}').split(/(\{[01]\})/)) {
    if (part === '{0}') {
      const input = Object.assign(document.createElement('input'), { type: 'number', min: '0', max: '10', step: '0.1', value: String(result.minWall), className: 'print-angle' })
      input.addEventListener('change', () => {
        settings.printMinWall = Math.min(10, Math.max(0, Number(String(input.value).replace(',', '.')) || 0))
        store()
        runPrintCheck()
      })
      thinText.appendChild(input)
    } else if (part === '{1}') {
      thinText.appendChild(document.createTextNode(result.minWall > 0 ? area(result.thinArea) : (labels['print.off'] || 'off')))
    } else {
      thinText.appendChild(document.createTextNode(part))
    }
  }
  // Inseln: Schicht beginnt in der Luft, dazu Stützsäulen (nur .scad)
  const islandRow = row(ISLAND_COLOR, escape(result.islands.length ? format('print.islands', 'Starts in mid-air: {0}', result.islands.length) : format('print.islands', 'Starts in mid-air: {0}', labels['print.none'] || 'none')), labels['print.islandsTip'])
  if (result.islands.length) {
    islandRow.classList.add('problem')
    if (printActions.pillars) {
      const link = Object.assign(document.createElement('button'), { type: 'button', className: 'print-link', textContent: labels['print.pillars'] || 'Add support pillars' })
      link.dataset.tip = labels['print.pillarsTip'] || ''
      link.addEventListener('click', addPillars)
      islandRow.lastChild.appendChild(document.createTextNode(' · '))
      islandRow.lastChild.appendChild(link)
    }
  }
  renderOrientationRows(row, escape, format)

  const closed = result.open === 0 && result.nonManifold === 0
  const edgeText = closed ? (labels['print.closed'] || 'Closed surface')
    : [result.open ? format('print.open', '{0} open edges', result.open) : null, result.nonManifold ? format('print.nonManifold', '{0} edges with more than two faces', result.nonManifold) : null].filter(Boolean).join(' · ')
  const edgeRow = row(closed ? null : OVERHANG_COLOR, escape(edgeText), closed ? null : labels['print.openTip'])
  if (!closed) edgeRow.classList.add('problem')

  // Volumen, Gewicht und Filament (voll gedruckt, die Füllung im Slicer macht es leichter)
  const material = MATERIALS[settings.printMaterial] ? settings.printMaterial : 'PLA'
  const cm3 = result.volume / 1000
  const grams = cm3 * MATERIALS[material]
  const meters = result.volume / FILAMENT_AREA / 1000
  const weightRow = row(null, '', labels['print.solidTip'])
  const weightText = weightRow.lastChild
  weightText.appendChild(document.createTextNode(`${closed ? '' : '≈ '}${number(cm3, 2)} cm³ · `))
  const select = Object.assign(document.createElement('select'), { className: 'print-material' })
  for (const name of Object.keys(MATERIALS)) select.appendChild(Object.assign(document.createElement('option'), { value: name, textContent: name, selected: name === material }))
  select.addEventListener('change', () => { settings.printMaterial = select.value; store(); renderPrintPanel() })
  weightText.appendChild(select)
  weightText.appendChild(document.createTextNode(` ${number(grams, grams < 10 ? 1 : 0)} g · ${number(meters, 2)} m`))
}

/** Zeile „Beste Lage“: Knopf, danach bis zu drei Vorschläge (Klick dreht das Modell so, wenn das Plugin es kann). */
function renderOrientationRows(row, escape, format) {
  const result = print.result
  const head = row(null, '', labels['print.orientTip'])
  const button = Object.assign(document.createElement('button'), { type: 'button', className: 'print-link', textContent: labels['print.orient'] || 'Suggest print orientation' })
  button.addEventListener('click', suggestOrientations)
  head.lastChild.appendChild(button)
  if (!print.orientations) return
  const locale = init.locale || undefined
  const number = (value, digits = 1) => value.toLocaleString(locale, { maximumFractionDigits: digits })
  const area = (mm2) => mm2 <= 0 ? '0' : mm2 < 100 ? `${number(mm2, 1)} mm²` : `${number(mm2 / 100, 2)} cm²`
  const describe = (score) => format('print.orientRow', 'overhangs {0} · on the bed {1} · height {2} mm', area(score.overhang), area(score.contact), number(score.height, 1))
  const current = print.orientations.current
  row(null, escape(`${labels['print.orientNow'] || 'Now'}: ${describe(current)}`)).classList.add('muted')
  print.orientations.list.forEach((score, index) => {
    const same = Math.abs(score.down[2] + 1) < 1e-6
    const element = row(null, escape(`${index + 1}. ${same ? (labels['print.orientKeep'] || 'as it is') + ': ' : ''}${describe(score)}`))
    if (same || !printActions.orient) return
    element.classList.add('clickable')
    element.dataset.tip = labels['print.orientApply'] || 'Turn the model into this orientation'
    element.addEventListener('click', () => applyOrientation(score.down))
  })
}

/** Vorschläge für die Drucklage zeigen (wie der Knopf in der Druckprüfung; Screenshot-Helfer). */
function suggestOrientations() {
  if (!print.result) return
  print.orientations = { list: bestOrientations(print.result.tris, print.result.angle), current: scoreOrientation(print.result.tris, [0, 0, -1], print.result.angle) }
  renderPrintPanel()
}

/** Modell so drehen, dass [down] (Szenen-Koordinaten) nach unten zeigt: Netzdateien wie „Fläche aufs Bett“, .scad per rotate(). */
function applyOrientation(down) {
  const normal = new Vector3(...down).normalize()
  const turned = turnDown(normal, targetMeshes(true))
  if (!turned) return
  print.orientations = null
  animateLayFlat(turned.meshes, turned.center, turned.turn, turned.lift, () => {
    if (printActions.orient === 'mesh') host.send({ type: 'transform', part: null, matrix: turned.matrix })
    else host.send({ type: 'orient', matrix: turned.matrix })
  })
}

/** Ab der Unterseite jeder Insel bis zum Material darunter (bzw. aufs Bett): Säulen in Koordinaten der Datei ans Plugin. */
function addPillars() {
  const result = print.result
  if (!result?.islands.length || !model) return
  model.updateMatrixWorld(true)
  const toFile = fileRoot()?.matrixWorld.clone().invert() || model.matrixWorld.clone().invert()
  const down = new Vector3(0, 0, -1)
  const ray = new Raycaster()
  const pillars = []
  for (const island of result.islands) {
    const start = new Vector3(island.x, island.y, island.z - 0.05)
    ray.set(start, down)
    const hit = ray.intersectObject(model, true).find((h) => h.object.isMesh && h.object.visible && h.distance > 0.01)
    const bottom = hit ? hit.point.z : result.minZ
    if (island.z - bottom < 1) continue
    const top = new Vector3(island.x, island.y, island.z).applyMatrix4(toFile)
    const foot = new Vector3(island.x, island.y, bottom).applyMatrix4(toFile)
    // Nur wenn Z der Datei auch oben ist (Säulen stehen entlang Z der Datei)
    if (Math.abs(top.x - foot.x) > 1e-6 || Math.abs(top.y - foot.y) > 1e-6) return
    // So dick wie die Unterseite (ein Zapfen mit 4 mm bekommt eine 4-mm-Säule), 2 bis 6 mm
    const d = Math.min(6, Math.max(2, Math.round(island.r * 20) / 10))
    pillars.push([...[top.x, top.y, foot.z, top.z].map((v) => Math.round(v * 100) / 100), d])
  }
  if (pillars.length) host.send({ type: 'pillars', pillars })
}

let statusTimer = null
function setStatus(text) {
  clearInterval(statusTimer)
  const status = $('status')
  if (!text) {
    status.hidden = true
    return
  }
  const started = performance.now()
  const show = () => {
    const seconds = Math.floor((performance.now() - started) / 1000)
    $('status-text').textContent = seconds >= 2 ? `${text} ${seconds} s` : text
  }
  show()
  statusTimer = setInterval(show, 1000)
  status.hidden = false
}

/** Hinweis statt Modell, z. B. wenn OpenSCAD fehlt; `link` löst eine Aktion im Plugin aus. */
function showEmpty({ text, link, keepModel }) {
  if (!keepModel) {
    clearModel()
    hasModel = false
    bounds = null
    updateInfo()
    updateGrid()
  }
  const empty = $('empty')
  empty.textContent = ''
  const box = document.createElement('div')
  box.textContent = text
  if (link) {
    box.appendChild(document.createElement('br'))
    const anchor = document.createElement('a')
    anchor.textContent = link.label
    anchor.addEventListener('click', () => host.send({ type: 'action', action: link.action }))
    box.appendChild(anchor)
  }
  empty.appendChild(box)
  empty.hidden = false
  requestRender()
}

function showError(text) {
  showEmpty({ text, keepModel: false })
}

function setMessages(list) {
  const box = $('messages')
  const items = $('messages-list')
  items.textContent = ''
  if (!list || list.length === 0) {
    box.hidden = true
    return
  }
  const counts = { error: 0, warning: 0, echo: 0 }
  for (const message of list) {
    if (message.level in counts) counts[message.level]++
    const item = document.createElement('li')
    item.className = message.level
    item.appendChild(document.createTextNode(message.text))
    if (message.line) {
      item.appendChild(document.createTextNode(' '))
      const where = document.createElement('span')
      where.className = 'where'
      where.textContent = message.where
      where.addEventListener('click', () => host.send({ type: 'navigate', file: message.file || null, line: message.line }))
      item.appendChild(where)
    }
    items.appendChild(item)
  }
  const summary = $('messages-summary')
  summary.textContent = ''
  for (const level of ['error', 'warning', 'echo']) {
    if (!counts[level]) continue
    const span = document.createElement('span')
    span.className = level
    // Beschriftung als „Einzahl|Mehrzahl“
    const [one, other = one] = (labels[`messages.${level}`] || level).split('|')
    span.textContent = `${counts[level]} ${counts[level] === 1 ? one : other}`
    summary.appendChild(span)
  }
  // Fehler gleich zeigen, Echo-Ausgaben nur auf Klick
  box.classList.toggle('open', counts.error > 0 || box.classList.contains('open'))
  box.hidden = false
}

$('messages-summary').addEventListener('click', () => $('messages').classList.toggle('open'))

// --- Theme ---

function setTheme(next) {
  theme = { ...theme, ...next }
  const root = document.documentElement.style
  for (const key of ['bg', 'fg', 'muted', 'panel', 'border', 'hover', 'active', 'error', 'warning']) {
    if (next[key]) root.setProperty(`--${key}`, next[key])
  }
  // Systemschrift des Mac heißt in Java „.AppleSystemUIFont“ - die kennt CSS nicht, dann bleibt system-ui
  if (next.font && !next.font.startsWith('.')) root.setProperty('--ide-font', `"${next.font}"`)
  if (next.fontSize) root.setProperty('--font-size', `${next.fontSize}px`)
  scene.background = new Color(theme.bg || '#f7f8fa')
  model?.traverse((child) => {
    if (!child.isMesh) return
    const materials = Array.isArray(child.material) ? child.material : [child.material]
    for (const material of materials) if (material.userData.themeColor) material.color.set(theme.model)
  })
  if (!settings.colors) applyColorMode()
  if (edges) rebuildEdges()
  updateGrid()
  updateBed()
  rebuildCaps()
  buildDimensions()
  requestRender()
}

// --- Gespeicherte Ansichtsoptionen (je Viewer-Seite, per localStorage des eingebetteten Browsers) ---

function readStored() {
  try {
    return JSON.parse(localStorage.getItem('scadsphere.settings') || '{}')
  } catch {
    return {}
  }
}

function store() {
  try {
    localStorage.setItem('scadsphere.settings', JSON.stringify({ colors: settings.colors, edges: settings.edges, grid: settings.grid, ortho: settings.ortho, bed: settings.bed, parts: settings.parts, transformRows: settings.transformRows, transformOrigin: settings.transformOrigin, printAngle: settings.printAngle, printMaterial: settings.printMaterial, splitConnector: settings.splitConnector }))
  } catch {
    // ohne Speicher eben nur für diese Sitzung
  }
}

// --- Bild für Screenshots/Export ---

function snapshot() {
  updateLabelScales()
  renderer.render(scene, camera)
  return renderer.domElement.toDataURL('image/png')
}

// --- GIF: Drehung um das Modell oder die Schritte einer $t-Animation ---

let recording = false
const recordHint = document.createElement('div')
recordHint.className = 'measure-hint top'
recordHint.hidden = true
document.body.appendChild(recordHint)

/** Aktuelles Bild verkleinert (längere Seite höchstens [maxSide] px) als RGBA. */
function captureFrame(maxSide) {
  updateLabelScales()
  renderer.render(scene, camera)
  const source = renderer.domElement
  const scale = Math.min(1, maxSide / Math.max(source.width, source.height))
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(2, Math.round(source.width * scale))
  canvas.height = Math.max(2, Math.round(source.height * scale))
  const context = canvas.getContext('2d', { willReadFrequently: true })
  context.fillStyle = theme.bg || '#ffffff'
  context.fillRect(0, 0, canvas.width, canvas.height)
  context.drawImage(source, 0, 0, canvas.width, canvas.height)
  return { data: context.getImageData(0, 0, canvas.width, canvas.height).data, width: canvas.width, height: canvas.height, canvas }
}

function encodeGif(frames, delay) {
  const gif = GIFEncoder()
  for (const frame of frames) {
    const palette = quantize(frame.data, 256)
    gif.writeFrame(applyPalette(frame.data, palette), frame.width, frame.height, { palette, delay })
  }
  gif.finish()
  const bytes = gif.bytes()
  let binary = ''
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return `data:image/gif;base64,${btoa(binary)}`
}

function showRecordProgress(done, total) {
  recordHint.hidden = !total
  recordHint.textContent = (labels['gif.recording'] || 'Recording GIF… {0} / {1}').replace('{0}', String(done)).replace('{1}', String(total))
}

const nextFrame = () => new Promise((resolve) => requestAnimationFrame(() => resolve()))

/** Einmal um das Modell herum (um die Achse nach oben durch den Blickpunkt), 36 Bilder. */
async function recordTurntable(steps = 36, maxSide = 480) {
  if (!hasModel || recording) return
  recording = true
  updateToolbar()
  const start = camera.position.clone()
  const target = controls.target.clone()
  const frames = []
  try {
    for (let i = 0; i < steps; i++) {
      showRecordProgress(i, steps)
      const angle = (i / steps) * Math.PI * 2
      camera.position.copy(start).sub(target).applyAxisAngle(new Vector3(0, 0, 1), angle).add(target)
      camera.lookAt(target)
      frames.push(captureFrame(maxSide))
      await nextFrame()
    }
    showRecordProgress(steps, steps)
    host.send({ type: 'gif', data: encodeGif(frames, 80) })
  } finally {
    camera.position.copy(start)
    camera.lookAt(target)
    controls.update()
    recording = false
    showRecordProgress(0, 0)
    updateToolbar()
    requestRender()
  }
}

/** Alle Schritte der $t-Animation: das Plugin rechnet jeden Schritt, hier wird er nach dem Laden aufgenommen. */
async function recordAnimation(maxSide = 480) {
  if (!timeAnimation || recording) return
  recording = true
  updateToolbar()
  const steps = timeAnimation.steps
  const back = timeAnimation.frame
  const frames = []
  try {
    for (let i = 0; i < steps; i++) {
      showRecordProgress(i, steps)
      const loaded = new Promise((resolve, reject) => {
        loadWaiters.push(resolve)
        setTimeout(() => reject(new Error('timeout')), 120000)
      })
      host.send({ type: 'animation', action: 'frame', value: i })
      await loaded
      await nextFrame()
      frames.push(captureFrame(maxSide))
    }
    showRecordProgress(steps, steps)
    host.send({ type: 'gif', data: encodeGif(frames, 100) })
  } catch (error) {
    host.send({ type: 'error', message: `GIF: ${error.message || error}` })
  } finally {
    host.send({ type: 'animation', action: 'frame', value: back })
    recording = false
    showRecordProgress(0, 0)
    updateToolbar()
  }
}

// --- Was der Nutzer gerade sieht (MCP-Werkzeug scad_view) ---

/** Blickrichtung als nächstliegende benannte Ansicht und als Vektor von der Kamera zum Blickpunkt. */
function viewName() {
  const dir = camera.position.clone().sub(controls.target).normalize()
  let best = null
  let bestDot = -2
  for (const [name, direction] of Object.entries(directions)) {
    if (name === 'below') continue
    const dot = direction.clone().normalize().dot(dir)
    if (dot > bestDot) { bestDot = dot; best = name }
  }
  return { name: bestDot > 0.98 ? best : `near ${best}`, direction: dir.toArray().map((v) => Math.round(v * 1000) / 1000) }
}

/** Bild ([image]: längere Seite in px, 0 = keins) und Zustand der Ansicht an das Plugin. */
function describe({ id, image }) {
  const message = { type: 'description', id, hasModel }
  try {
    if (hasModel) {
      const size = bounds.getSize(new Vector3())
      message.bounds = [bounds.min.toArray(), bounds.max.toArray()].map((v) => v.map((x) => Math.round(x * 1000) / 1000))
      message.size = size.toArray().map((x) => Math.round(x * 1000) / 1000)
    }
    message.view = viewName()
    message.ortho = settings.ortho
    message.upAxis = upAxis
    message.section = section.on ? { axis: section.fileAxis, value: Math.round(sectionFileValue() * 1000) / 1000, flip: section.flip } : null
    message.kept = kept.children.map((group) => group.userData.text).filter(Boolean)
    message.measure = measureLabel.hidden ? null : measureLabel.textContent
    message.dimensions = !!settings.dimensions
    message.bed = bedProblem()
    message.selectedPart = selectedPart
    message.hiddenParts = [...hiddenParts]
    message.animation = timeAnimation ? { frame: timeAnimation.frame, steps: timeAnimation.steps } : null
    message.caret = !!caretOverlay
    message.splitCuts = split.cuts.map(({ axis, value, pins }) => ({ axis: 'xyz'[axis], value, pins: pins.length }))
    if (print.on && print.result) {
      const r = print.result
      message.print = {
        angle: r.angle, overhangArea: r.overhangArea, contactArea: r.contactArea, islands: r.islands.map(({ x, y, z }) => [x, y, z].map((v) => Math.round(v * 100) / 100)),
        minWall: r.minWall, thinArea: r.thinArea, openEdges: r.open, nonManifoldEdges: r.nonManifold, volume: r.volume, material: settings.printMaterial,
      }
    }
    if (image > 0 && hasModel) message.image = captureFrame(image).canvas.toDataURL('image/png')
  } catch (error) {
    message.error = String(error.message || error)
  }
  host.send(message)
}

/** Zustand für Tests über die DevTools-Schnittstelle. */
function state() {
  return {
    camera: camera.position.toArray(),
    target: controls.target.toArray(),
    bounds: bounds ? [bounds.min.toArray(), bounds.max.toArray()] : null,
    size: [view.clientWidth, view.clientHeight, window.devicePixelRatio],
    ortho: settings.ortho,
    colors: settings.colors,
    modelHasColors,
    bed: bedProblem(),
    measure: measure.points.map((p) => p.toArray()),
    measureMode: measure.on ? measure.mode : null,
    measureHint: measureHint.hidden ? null : measureHint.textContent,
    measureText: measureLabel.hidden ? null : measureLabel.textContent,
    section: section.on ? { axis: section.axis, fileAxis: section.fileAxis, value: section.value, fileValue: sectionFileValue(), flip: section.flip } : null,
    overlay: !!overlay,
    caret: !!caretOverlay,
    palette: palette ? { open: settings.parts && !partsPanel.hidden, part: selectedPart, transform: transformOpen,
      assigned: assignedKeys() } : null,
  }
}

/** Meldungsliste aufklappen (sonst nur bei Fehlern von selbst). */
function expandMessages() {
  $('messages').classList.add('open')
}

/** Für Screenshots und Tests: Schnitt setzen ({ axis, fraction, flip }) bzw. ausschalten (null). */
function setSection(next) {
  if (!next) {
    if (section.on) toggleSection()
    return
  }
  Object.assign(section, { fileAxis: next.axis || 'z', fraction: next.fraction ?? 0.5, flip: !!next.flip })
  if (!section.on) toggleSection()
  updateSectionRange()
  applySection()
}

/** Für Screenshots und Tests: Messung zwischen zwei Punkten ([x, y, z]) zeigen. */
/** Messpunkte vorgeben (Screenshots, Tests): Liste von Punkten (Abstand) oder { mode, points }. */
function setMeasure(value) {
  // false: Messen beenden (behaltene Messungen bleiben)
  if (value === false) {
    if (measure.on) toggleMeasure()
    return
  }
  const points = Array.isArray(value) ? value : value?.points
  measure.mode = (!Array.isArray(value) && value?.mode) || 'distance'
  clearMeasure()
  if (measure.mode === 'hole' || measure.mode === 'area') {
    // Wie Klicks auf die Punkte aus der aktuellen Blickrichtung (Screenshot-Helfer); bei Flächen die weiteren mit Shift
    if (!measure.on) toggleMeasure()
    ;(points || []).forEach((point, index) => {
      const target = new Vector3(...point).project(camera)
      raycaster.setFromCamera(new Vector2(target.x, target.y), camera)
      const hit = raycaster.intersectObject(model, true).find((h) => h.object.isMesh)
      if (!hit) return
      if (measure.mode === 'area') return pickArea(hit, index > 0)
      const hole = index === 0 ? fitHole(hit) : null
      if (hole) showHole(hole)
    })
    updateToolbar()
    requestRender()
    return
  }
  for (const point of points || []) addMeasurePoint(new Vector3(...point))
  updateToolbar()
  requestRender()
}

// --- Teile und Farben (OBJ mit MTL, 3MF): Liste der Materialien, Klick ins Modell wählt aus, Farbe wählt die IDE ---

let palette = null          // { entries: [{ key, name, color, parts, matchName, matchColor }], hint, canSeparate }
let selectedPart = null
let hoverParts = new Set()
const partsPanel = document.createElement('div')
partsPanel.className = 'parts-panel'
partsPanel.hidden = true
document.body.appendChild(partsPanel)

const colorDistance = (a, b) => (a.r - b.r) ** 2 + (a.g - b.g) ** 2 + (a.b - b.b) ** 2

/** Nächstliegender Eintrag zur Farbe [color] unter [candidates] (Rundung beim Laden verschiebt um wenige Stufen). */
function nearest(candidates, color) {
  let best = null
  let bestDistance = Infinity
  for (const entry of candidates) {
    const distance = colorDistance(new Color(entry.color), color)
    if (distance < bestDistance) { bestDistance = distance; best = entry }
  }
  return best
}

function materialsOf(object) {
  const list = []
  object?.traverse((child) => {
    if (!child.isMesh) return
    for (const material of Array.isArray(child.material) ? child.material : [child.material]) list.push(material)
  })
  return list
}

/** Jedem Material seinen Eintrag zuordnen (userData.paletteKey). */
function assignPalette() {
  if (!model) return
  for (const material of materialsOf(model)) {
    delete material.userData.paletteKey
    if (!palette || material.vertexColors) continue
    const original = material.userData.original?.color || material.color
    const byName = palette.entries.filter((e) => e.matchName !== null && e.matchName === material.name)
    const entry = byName.length && byName[0].matchColor ? nearest(byName, original) : byName[0]
    if (entry) material.userData.paletteKey = entry.key
  }
  applyHighlight()
}

function assignedKeys() {
  return [...new Set(materialsOf(model).map((m) => m.userData.paletteKey).filter(Boolean))]
}

function setPalette(next) {
  palette = next && (next.entries.length || next.canSeparate || next.editable) ? next : null
  if (selectedPart && !partNames().includes(selectedPart)) selectedPart = null
  assignPalette()
  buildToolbar()
  renderParts()
  renderTransform()
}

function toggleParts() {
  settings.parts = !settings.parts
  store()
  updateToolbar()
  renderParts()
  applyHighlight()
}

const lineSvg = (path) => `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linejoin="round" stroke-linecap="round">${path}</svg>`
const partIcons = {
  rename: '<path d="M2.5 13.5h3l7.5-7.5-3-3L2.5 10.5z"/><path d="M8.5 4.5l3 3"/>',
  eye: '<path d="M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8s-2.4 4.5-6.5 4.5S1.5 8 1.5 8z"/><circle cx="8" cy="8" r="2"/>',
  hidden: '<path d="M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8s-2.4 4.5-6.5 4.5S1.5 8 1.5 8z"/><circle cx="8" cy="8" r="2"/><path d="M2.5 13.5l11-11"/>',
  assign: '<circle cx="4.5" cy="8" r="2.5"/><path d="M8 8h6M11.5 5.5 14 8l-2.5 2.5"/>',
  chevronRight: '<path d="M6 4l4 4-4 4"/>',
  chevronDown: '<path d="M4 6l4 4 4-4"/>',
  transform: '<path d="M8 1.5v13M1.5 8h13M8 1.5 6.3 3.2M8 1.5l1.7 1.7M8 14.5l-1.7-1.7M8 14.5l1.7-1.7M1.5 8l1.7-1.7M1.5 8l1.7 1.7M14.5 8l-1.7-1.7M14.5 8l-1.7 1.7"/>',
  separate: '<rect x="2" y="5" width="7" height="7" rx="1"/><path d="M7 2.5h5.5a1 1 0 0 1 1 1V9"/>',
  delete: '<path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.7 9h5.6l.7-9"/>',
  apply: '<path d="M3 8.5l3 3 7-7"/>',
  layFlat: '<path d="M2 13.5h12"/><path d="M4.5 11l3.5-7 3.5 7z"/><path d="M8 4V1.5" opacity=".5"/>',
  close: '<path d="M4 4l8 8M12 4l-8 8"/>',
}
const hiddenParts = new Set()

function iconButton(icon, tip, onClick, className = 'parts-undo') {
  const button = document.createElement('button')
  button.type = 'button'
  button.className = className
  button.dataset.tip = tip
  button.innerHTML = lineSvg(partIcons[icon])
  button.addEventListener('click', (event) => { event.stopPropagation(); onClick() })
  return button
}

/** Benannte Teile des Modells in Dateireihenfolge (OBJ: Gruppen, 3MF: Objekte). */
function partNames() {
  const names = []
  model?.traverse((child) => { if (child.isMesh && child.name && !names.includes(child.name)) names.push(child.name) })
  return names
}

const partEntries = (name) => palette?.entries.filter((e) => e.parts.includes(name)) || []

const expandedKeys = new Set()
let partsFilter = ''
let assignOpen = null   // Teil, dessen Liste „Material zuweisen“ offen ist
let dragPart = null

/** Gruppen der Liste: je Material seine Teile (nur Teile, die das Modell wirklich hat), am Ende Teile ohne Material. */
function partGroups() {
  const names = partNames()
  const groups = []
  const covered = new Set()
  for (const entry of palette?.entries || []) {
    const parts = entry.parts.filter((p) => names.includes(p))
    if (!parts.length) continue
    parts.forEach((p) => covered.add(p))
    groups.push({ entry, parts })
  }
  const rest = names.filter((n) => !covered.has(n))
  if (rest.length) groups.push({ entry: null, parts: rest })
  return groups
}

function eyeButton(hidden, tip, onClick) {
  const button = iconButton(hidden ? 'hidden' : 'eye', tip, onClick, 'parts-undo parts-eye')
  button.classList.toggle('on', hidden)
  return button
}

function swatchButton(entry, part) {
  const swatch = document.createElement('button')
  swatch.type = 'button'
  swatch.className = 'swatch'
  swatch.style.background = entry.color
  swatch.dataset.tip = `${labels['parts.pick'] || 'Change color'}: ${entry.name}`
  swatch.addEventListener('click', (event) => {
    event.stopPropagation()
    if (part) select(part)
    host.send({ type: 'palette', action: 'color', key: entry.key })
  })
  return swatch
}

/** Ziel zum Hineinziehen: ein Teil auf ein Material ziehen weist es ihm zu. */
function dropTarget(row, entry) {
  if (!entry) return
  row.addEventListener('dragover', (event) => {
    if (!dragPart || partEntries(dragPart).some((e) => e.key === entry.key)) return
    event.preventDefault()
    row.classList.add('drop')
  })
  row.addEventListener('dragleave', () => row.classList.remove('drop'))
  row.addEventListener('drop', (event) => {
    event.preventDefault()
    row.classList.remove('drop')
    if (dragPart) assignMaterial(dragPart, entry.key)
  })
}

function assignMaterial(part, key) {
  assignOpen = null
  host.send({ type: 'palette', action: 'assign', key, part })
}

function hoverOn(names) {
  return {
    enter: () => { hoverParts = new Set(names); applyHighlight() },
    leave: () => { hoverParts = new Set(); applyHighlight() },
  }
}

/** Zeile eines Teils; [entry]: sein Material in dieser Gruppe (Einzelzeile zeigt Farbfeld und Materialname). */
function partRow(name, entry, single) {
  const row = document.createElement('div')
  row.className = 'parts-row' + (single ? '' : ' parts-child')
  row.dataset.part = name
  row.classList.toggle('selected', name === selectedPart)
  row.classList.toggle('hidden-part', hiddenParts.has(name))
  row.draggable = true
  row.addEventListener('dragstart', (event) => { dragPart = name; event.dataTransfer.setData('text/plain', name) })
  row.addEventListener('dragend', () => { dragPart = null })
  if (single) {
    // Platz des Aufklapp-Pfeils, damit die Farbfelder mit denen der Gruppen fluchten
    row.appendChild(Object.assign(document.createElement('span'), { className: 'parts-chevron-space' }))
    if (entry) row.appendChild(swatchButton(entry, name))
    else row.appendChild(Object.assign(document.createElement('span'), { className: 'swatch none' }))
    dropTarget(row, entry)
  }
  const text = document.createElement('div')
  text.className = 'parts-text'
  const label = document.createElement('div')
  label.className = 'parts-name'
  label.textContent = name
  text.appendChild(label)
  if (single && entry) {
    const sub = document.createElement('div')
    sub.className = 'parts-sub'
    sub.textContent = entry.name
    text.appendChild(sub)
  }
  row.appendChild(text)
  const tools = document.createElement('div')
  tools.className = 'row-tools'
  if (name === selectedPart) {
    tools.appendChild(iconButton('rename', labels['parts.renameTip'] || 'Rename', () => partAction('rename', name)))
    if (palette?.entries.length) {
      tools.appendChild(iconButton('assign', labels['parts.assignTip'] || 'Assign material', () => {
        assignOpen = assignOpen === name ? null : name
        renderParts()
      }))
    }
    const shared = partEntries(name).find((e) => partGroups().find((g) => g.entry === e)?.parts.length > 1)
    if (palette?.canSeparate && shared) {
      tools.appendChild(iconButton('separate', labels['parts.separateTip'] || 'Own material for this part',
        () => host.send({ type: 'palette', action: 'separate', key: shared.key, part: name })))
    }
    tools.appendChild(iconButton('delete', labels['parts.deleteTip'] || 'Delete', () => partAction('delete', name)))
  }
  tools.appendChild(eyeButton(hiddenParts.has(name), labels['parts.hideTip'] || 'Hide', () => {
    if (hiddenParts.has(name)) hiddenParts.delete(name)
    else hiddenParts.add(name)
    applyHidden()
    renderParts()
  }))
  row.appendChild(tools)
  row.addEventListener('click', () => select(name === selectedPart ? null : name))
  const hover = hoverOn([name])
  row.addEventListener('pointerenter', hover.enter)
  row.addEventListener('pointerleave', hover.leave)
  return row
}

/** Liste „Material zuweisen“ unter dem gewählten Teil. */
function assignList(name) {
  const list = document.createElement('div')
  list.className = 'parts-assign'
  const current = new Set(partEntries(name).map((e) => e.key))
  for (const entry of palette.entries) {
    if (current.has(entry.key)) continue
    const item = document.createElement('button')
    item.type = 'button'
    item.className = 'parts-assign-item'
    const swatch = document.createElement('span')
    swatch.className = 'swatch'
    swatch.style.background = entry.color
    item.append(swatch, entry.name)
    item.addEventListener('click', (event) => { event.stopPropagation(); assignMaterial(name, entry.key) })
    list.appendChild(item)
  }
  return list
}

function renderParts() {
  partsPanel.hidden = !palette || palette.parts === false || !settings.parts
  if (partsPanel.hidden) return
  const scroll = partsPanel.querySelector('.parts-list')?.scrollTop || 0
  const focused = document.activeElement?.classList.contains('parts-search')
  partsPanel.textContent = ''
  const title = document.createElement('div')
  title.className = 'parts-title'
  const titleText = document.createElement('span')
  titleText.textContent = labels['parts.title'] || 'Parts'
  title.appendChild(titleText)
  title.appendChild(iconButton('close', labels['close'] || 'Close', toggleParts))
  partsPanel.appendChild(title)
  if (palette.hint) {
    const hint = document.createElement('div')
    hint.className = 'parts-hint'
    hint.textContent = palette.hint
    partsPanel.appendChild(hint)
  }
  if (!palette.entries.length && palette.canSeparate) {
    const empty = document.createElement('div')
    empty.className = 'parts-hint'
    empty.textContent = labels['parts.empty'] || 'This file has no colors yet.'
    const create = document.createElement('button')
    create.type = 'button'
    create.className = 'parts-create'
    create.textContent = labels['parts.create'] || 'Create .mtl file'
    create.addEventListener('click', () => host.send({ type: 'palette', action: 'create' }))
    partsPanel.append(empty, create)
  }
  const names = partNames()
  // Suche ab 15 Teilen
  if (names.length > 15) {
    const search = document.createElement('input')
    search.type = 'text'
    search.className = 'parts-search'
    search.placeholder = labels['parts.search'] || 'Filter parts'
    search.value = partsFilter
    search.addEventListener('input', () => { partsFilter = search.value; renderParts() })
    partsPanel.appendChild(search)
    if (focused) requestAnimationFrame(() => { search.focus(); search.setSelectionRange(search.value.length, search.value.length) })
  } else {
    partsFilter = ''
  }
  const filter = partsFilter.trim().toLowerCase()
  const list = document.createElement('div')
  list.className = 'parts-list'
  const [one, other = one] = (labels['parts.count'] || 'part|parts').split('|')
  for (const { entry, parts } of partGroups()) {
    const shown = filter ? parts.filter((p) => p.toLowerCase().includes(filter)) : parts
    if (!shown.length) continue
    if (parts.length === 1) {
      list.appendChild(partRow(parts[0], entry, true))
      if (assignOpen === parts[0] && parts[0] === selectedPart) list.appendChild(assignList(parts[0]))
      continue
    }
    const key = entry?.key ?? ''
    const open = expandedKeys.has(key) || !!filter || parts.includes(selectedPart)
    const head = document.createElement('div')
    head.className = 'parts-row parts-group'
    const chevron = iconButton(open ? 'chevronDown' : 'chevronRight', '', () => {
      if (expandedKeys.has(key)) expandedKeys.delete(key)
      else expandedKeys.add(key)
      renderParts()
    }, 'parts-undo parts-chevron')
    head.appendChild(chevron)
    if (entry) head.appendChild(swatchButton(entry, null))
    else head.appendChild(Object.assign(document.createElement('span'), { className: 'swatch none' }))
    const text = document.createElement('div')
    text.className = 'parts-text'
    const label = document.createElement('div')
    label.className = 'parts-name'
    label.textContent = entry ? entry.name : (labels['parts.noMaterial'] || 'No material')
    const sub = document.createElement('div')
    sub.className = 'parts-sub'
    sub.textContent = `${parts.length} ${parts.length === 1 ? one : other}`
    text.append(label, sub)
    head.appendChild(text)
    const tools = document.createElement('div')
    tools.className = 'row-tools'
    const allHidden = parts.every((p) => hiddenParts.has(p))
    tools.appendChild(eyeButton(allHidden, labels['parts.hideAllTip'] || 'Hide all parts with this material', () => {
      parts.forEach((p) => allHidden ? hiddenParts.delete(p) : hiddenParts.add(p))
      applyHidden()
      renderParts()
    }))
    head.appendChild(tools)
    head.classList.toggle('hidden-part', allHidden)
    head.addEventListener('click', () => chevron.click())
    const hover = hoverOn(parts)
    head.addEventListener('pointerenter', hover.enter)
    head.addEventListener('pointerleave', hover.leave)
    dropTarget(head, entry)
    list.appendChild(head)
    if (!open) continue
    for (const part of shown) {
      list.appendChild(partRow(part, entry, false))
      if (assignOpen === part && part === selectedPart) list.appendChild(assignList(part))
    }
  }
  partsPanel.appendChild(list)
  list.scrollTop = scroll
  list.querySelector('.parts-row.selected')?.scrollIntoView({ block: 'nearest' })
}

function partAction(action, part) {
  host.send({ type: 'palette', action, part })
  // Umbenennen: Auswahl bleibt (die IDE meldet den neuen Namen über selectPart), Löschen hebt sie auf
  if (action === 'delete') select(null)
}

let pendingSelect = null

/** Nach dem Umbenennen das Teil unter neuem Namen wählen, sobald das neu geladene Modell es hat. */
function selectPart(name) {
  pendingSelect = name
  if (partNames().includes(name)) { pendingSelect = null; select(name) }
}

/** Ausgeblendete Teile (nach Namen) unsichtbar machen - die Datei bleibt, wie sie ist. */
function applyHidden() {
  model?.traverse((child) => { if (child.isMesh) child.visible = !hiddenParts.has(child.name) })
  modelVersion++
  refreshPrintCheck()
  requestRender()
}

function select(part) {
  if (part !== selectedPart) assignOpen = null
  selectedPart = part
  renderParts()
  renderTransform()
  applyHighlight()
}

/** Ausgewähltes bzw. überfahrenes Teil leicht aufhellen (jedes Teil hat eigene Materialien, siehe setModel). */
function applyHighlight() {
  const active = palette ? (hoverParts.size ? hoverParts : new Set(selectedPart ? [selectedPart] : [])) : new Set()
  const glow = new Color(theme.active || '#3574f0').multiplyScalar(0.45)
  model?.traverse((child) => {
    if (!child.isMesh) return
    const on = active.has(child.name)
    for (const material of Array.isArray(child.material) ? child.material : [child.material]) material.emissive?.copy(on ? glow : new Color(0x000000))
  })
  requestRender()
}

// --- Werkzeug „Transformieren“: Verschieben, Drehen (relativ/absolut), Skalieren - je Zeile mit Übernehmen ---

let transformOpen = false
const transformMode = { move: 'rel', rotate: 'rel', scale: 'rel' }
let transformSync = true
const transformPanel = document.createElement('div')
transformPanel.className = 'transform-panel'
transformPanel.hidden = true
document.body.appendChild(transformPanel)

function openTransform(rows) {
  // rows (Screenshot-Helfer): sichtbare Zeilen vorgeben
  if (Array.isArray(rows)) { settings.transformRows = rows; store() }
  transformOpen = true
  renderTransform()
  updateToolbar()
}

function toggleTransform() {
  transformOpen = !transformOpen
  if (!transformOpen) setLayFlat(false)
  renderTransform()
  updateToolbar()
}

/** Meshes des Ziels: ausgewähltes Teil oder das ganze Modell. */
function targetMeshes(whole = false) {
  const list = []
  model?.traverse((child) => { if (child.isMesh && (whole || !selectedPart || child.name === selectedPart)) list.push(child) })
  return list
}

/** Umriss des Ziels in Koordinaten der Datei: Die Felder zeigen die Achsen der Datei (bei Y oben ist Y die Höhe). */
function targetBox() {
  const box = new Box3()
  for (const mesh of targetMeshes()) box.expandByObject(mesh)
  const root = fileRoot()
  if (!root || box.isEmpty()) return box
  root.updateMatrixWorld(true)
  return box.applyMatrix4(root.matrixWorld.clone().invert())
}

/**
 * Wohin Achse [fileAxis] der Datei in der Ansicht zeigt: Ansichtsachse und ob umgekehrt (bei Y oben zeigt Z der
 * Datei nach vorne, also -Y der Ansicht). Der Bezugspunkt ist je Ansichtsachse gespeichert (links/vorne/unten …).
 */
function axisView(fileAxis) {
  const root = fileRoot()
  const direction = new Vector3().setComponent(fileAxis, 1)
  if (root) direction.transformDirection(root.matrixWorld)
  const view = [0, 1, 2].reduce((best, i) => Math.abs(direction.getComponent(i)) > Math.abs(direction.getComponent(best)) ? i : best, 0)
  return { view, flip: direction.getComponent(view) < 0 }
}

const swapEnd = (mode) => mode === 'min' ? 'max' : mode === 'max' ? 'min' : mode

function originLabels(fileAxis) {
  const { view, flip } = axisView(fileAxis)
  const axis = ['x', 'y', 'z'][view]
  const names = (labels[`transform.origin.${axis}`] || 'min|mid|max').split('|')
  const tips = (labels[`transform.originTip.${axis}`] || 'min|center|max').split('|')
  return flip ? { names: names.reverse(), tips: tips.reverse() } : { names, tips }
}

/** Wurzel des Geladenen (in der Hülle): Ihr Koordinatensystem ist das der Datei. */
const fileRoot = () => model?.children[0]

/** 3MF-Objekt des Teils (Kind der Wurzel, trägt die Lage aus dem Build-Eintrag); null bei OBJ bzw. ganzem Modell. */
function placedNode() {
  if (currentFormat !== '3mf' || !selectedPart) return null
  const root = fileRoot()
  let node = targetMeshes()[0]
  while (node && node.parent !== root) node = node.parent
  return node || null
}

const round = (value, digits = 3) => String(Math.round(value * 10 ** digits) / 10 ** digits).replace(/^-0$/, '0')

function renderTransform() {
  transformPanel.hidden = !transformOpen || !palette || !model
  if (transformPanel.hidden) { if (originMarker) showOrigin(null); return }
  transformPanel.textContent = ''
  const head = document.createElement('div')
  head.className = 'parts-title transform-head'
  const headText = document.createElement('span')
  headText.textContent = `${labels['transform.title'] || 'Transform'}: ${selectedPart || labels['parts.whole'] || 'Whole model'}`
  head.appendChild(headText)
  // Umschalter: welche Zeilen zu sehen sind (mehrere gleichzeitig) - wer nur skaliert, spart Platz für die Ansicht
  const switcher = document.createElement('span')
  switcher.className = 'transform-switch'
  for (const kind of ['origin', 'move', 'rotate', 'scale']) {
    const button = document.createElement('button')
    button.type = 'button'
    button.textContent = labels[`transform.${kind}`] || kind
    const on = settings.transformRows.includes(kind)
    button.classList.toggle('on', on)
    button.addEventListener('click', () => {
      const next = on ? settings.transformRows.filter((k) => k !== kind) : [...settings.transformRows, kind]
      if (!next.some((k) => k !== 'origin')) return
      settings.transformRows = next
      store()
      renderTransform()
    })
    switcher.appendChild(button)
  }
  head.appendChild(switcher)
  // Fläche aufs Bett: Klick ins Modell dreht so, dass die getroffene Fläche unten liegt
  const lay = iconButton('layFlat', labels['transform.layFlatTip'] || 'Lay face on bed: click a face in the view', () => setLayFlat(!layFlat.on))
  lay.classList.toggle('on', layFlat.on)
  head.appendChild(lay)
  head.appendChild(iconButton('close', labels['close'] || 'Close', toggleTransform))
  transformPanel.appendChild(head)
  const box = targetBox()
  const center = box.isEmpty() ? new Vector3() : box.getCenter(new Vector3())
  const size = box.isEmpty() ? new Vector3() : box.getSize(new Vector3())
  const position = originPoint(box)
  showOrigin(position)
  const node = placedNode()
  const rotation = node ? new Euler().setFromQuaternion(node.quaternion, 'XYZ') : null
  const rows = [
    { kind: 'move', unit: '', current: position, neutral: 0 },
    { kind: 'rotate', unit: '°', current: rotation ? [rotation.x, rotation.y, rotation.z].map((r) => r * 180 / Math.PI) : null, neutral: 0 },
    // Skalieren: relativ in Prozent, absolut als Zielmaß je Achse
    { kind: 'scale', unit: transformMode.scale === 'abs' ? '' : '%', current: [size.x, size.y, size.z], neutral: 100 },
  ]
  // Bezugspunkt je Achse: Minimum (links/vorne/unten), Mitte oder Maximum - für Abs, Drehen und Skalieren
  if (settings.transformRows.includes('origin')) {
    const originName = document.createElement('span')
    originName.className = 'transform-name'
    originName.textContent = labels['transform.origin'] || 'Origin'
    transformPanel.append(originName, document.createElement('span'))
    ;['x', 'y', 'z'].forEach((axis, i) => {
      const group = document.createElement('span')
      group.className = 'transform-mode transform-origin'
      const { names, tips } = originLabels(i)
      ;['min', 'mid', 'max'].forEach((value, k) => {
        const button = document.createElement('button')
        button.type = 'button'
        button.textContent = names[k]
        button.dataset.tip = tips[k]
        const { view, flip } = axisView(i)
        const stored = flip ? swapEnd(value) : value
        button.classList.toggle('on', settings.transformOrigin[view] === stored)
        button.addEventListener('click', () => {
          settings.transformOrigin = settings.transformOrigin.map((v, j) => j === view ? stored : v)
          store()
          renderTransform()
        })
        group.appendChild(button)
      })
      // Spalten wie die Eingabefelder: Achse | Feld | Einheit
      transformPanel.append(document.createElement('span'), group, document.createElement('span'))
    })
    transformPanel.appendChild(document.createElement('span'))
  }
  for (const row of rows.filter((r) => settings.transformRows.includes(r.kind))) {
    const name = document.createElement('span')
    name.className = 'transform-name'
    name.textContent = labels[`transform.${row.kind}`] || row.kind
    transformPanel.appendChild(name)
    const absAllowed = row.kind !== 'rotate' || !!row.current
    if (!absAllowed) transformMode.rotate = 'rel'
    const toggle = document.createElement('span')
    toggle.className = 'transform-mode'
    for (const mode of ['rel', 'abs']) {
      const button = document.createElement('button')
      button.type = 'button'
      button.textContent = labels[`transform.${mode}`] || mode
      button.classList.toggle('on', transformMode[row.kind] === mode)
      button.disabled = mode === 'abs' && !absAllowed
      if (button.disabled) button.dataset.tip = labels['transform.noAbsRotation'] || ''
      else if (mode === 'abs') button.dataset.tip = labels[`transform.absHint.${row.kind}`] || ''
      button.addEventListener('click', () => { transformMode[row.kind] = mode; renderTransform() })
      toggle.appendChild(button)
    }
    transformPanel.appendChild(toggle)
    const abs = transformMode[row.kind] === 'abs'
    const inputs = []
    ;['X', 'Y', 'Z'].forEach((axis, i) => {
      transformPanel.appendChild(Object.assign(document.createElement('span'), { className: 'transform-axis', textContent: axis }))
      const input = document.createElement('input')
      input.type = 'text'
      input.inputMode = 'decimal'
      input.value = abs ? round(row.current[i], row.kind === 'rotate' ? 2 : 3) : String(row.neutral)
      input.addEventListener('keydown', (event) => { if (event.key === 'Enter') apply() })
      // Synchron skalieren: die anderen Achsen im selben Verhältnis mitziehen
      if (row.kind === 'scale') {
        input.addEventListener('input', () => {
          const value = Number(input.value.replace(',', '.'))
          if (!transformSync || !Number.isFinite(value)) return
          inputs.forEach((other, k) => {
            if (k === i) return
            other.value = abs ? round(row.current[i] ? row.current[k] * value / row.current[i] : row.current[k], 3) : input.value
          })
        })
      }
      inputs.push(input)
      const unit = document.createElement('span')
      unit.className = 'transform-unit'
      unit.textContent = row.unit
      transformPanel.append(input, unit)
    })
    const apply = () => {
      const values = inputs.map((input) => Number(input.value.replace(',', '.')))
      if (values.some((v) => !Number.isFinite(v))) return
      if (row.kind === 'scale') {
        const factors = values.map((v, i) => abs ? (row.current[i] ? v / row.current[i] : 1) : v / 100)
        if (factors.some((f) => f <= 0)) return
        applyTransform('scale', 'rel', factors, position)
      } else {
        applyTransform(row.kind, transformMode[row.kind], values, position)
      }
      // Relativ: Felder gleich wieder auf den neutralen Wert für den nächsten Schritt; absolut füllt das Neuladen
      if (!abs) inputs.forEach((input) => { input.value = String(row.neutral) })
    }
    transformPanel.appendChild(iconButton('apply', labels['transform.apply'] || 'Apply', apply))
  }
  // Synchron (nur Skalieren): eine Achse ändern zieht die anderen mit
  if (!settings.transformRows.includes('scale')) return
  const sync = document.createElement('label')
  sync.className = 'transform-sync'
  const check = document.createElement('input')
  check.type = 'checkbox'
  check.checked = transformSync
  check.addEventListener('change', () => { transformSync = check.checked })
  sync.append(check, labels['transform.sync'] || 'Scale uniformly')
  transformPanel.appendChild(sync)
}

/** Bezugspunkt der Auswahl laut Einstellung (Weltkoordinaten der Ansicht). */
function originPoint(box) {
  if (box.isEmpty()) return [0, 0, 0]
  return ['x', 'y', 'z'].map((axis, i) => {
    const { view, flip } = axisView(i)
    const mode = flip ? swapEnd(settings.transformOrigin[view]) : settings.transformOrigin[view]
    return mode === 'min' ? box.min[axis] : mode === 'max' ? box.max[axis] : (box.min[axis] + box.max[axis]) / 2
  })
}

let originMarker = null

/** Bezugspunkt als kleiner Punkt in der Ansicht (null: ausblenden). */
function showOrigin(point) {
  if (originMarker) {
    scene.remove(originMarker)
    originMarker.geometry.dispose()
    originMarker.material.dispose()
    originMarker = null
  }
  if (point) {
    const radius = Math.max((hasModel ? bounds.getSize(new Vector3()).length() : 50) / 200, 0.05)
    originMarker = new Mesh(new SphereGeometry(radius, 12, 8), new MeshBasicMaterial({ color: theme.active || '#3574f0', depthTest: false }))
    originMarker.position.set(...point)
    const root = fileRoot()
    if (root) originMarker.position.applyMatrix4(root.matrixWorld)
    originMarker.renderOrder = 10
    scene.add(originMarker)
  }
  requestRender()
}

/** Matrix in Weltkoordinaten bilden, in die der Datei umrechnen und an die IDE geben (die schreibt die Datei). */
// --- Fläche aufs Bett (wie im Slicer): Klick auf eine Fläche, das Ziel wird gedreht, bis sie nach unten zeigt ---

const layFlat = { on: false }
const layFlatHint = document.createElement('div')
layFlatHint.className = 'measure-hint top'
layFlatHint.hidden = true
document.body.appendChild(layFlatHint)

let layFlatHintTimer = null

function setLayFlat(on) {
  if (layFlat.on === on) return
  layFlat.on = on
  if (on && measure.on) toggleMeasure()
  clearTimeout(layFlatHintTimer)
  layFlatHint.hidden = !on
  layFlatHint.textContent = labels['transform.layFlatHint'] || 'Click the face that should lie on the bed · Esc cancels'
  renderer.domElement.style.cursor = on ? 'crosshair' : (measure.on ? 'crosshair' : '')
  renderTransform()
}

/**
 * Dreht das gewählte Teil (bzw. das ganze Modell) um seine Mitte, bis die Normale der getroffenen Fläche nach unten zeigt;
 * der tiefste Punkt bleibt auf seiner Höhe. Die Matrix geht wie beim Transformieren in Koordinaten der Datei ans Plugin.
 */
function applyLayFlat(hit) {
  const root = fileRoot()
  if (!root || !hit.face) return false
  // Mit gewähltem Teil: ein Klick auf ein anderes Teil wählt dieses und dreht es gleich
  if (selectedPart && hit.object.name !== selectedPart) {
    if (!partNames().includes(hit.object.name)) return false
    select(hit.object.name)
  }
  root.updateMatrixWorld(true)
  const normal = hit.face.normal.clone().transformDirection(hit.object.matrixWorld)
  // Die sichtbare Seite zählt (Netze mit verdrehter Umlaufrichtung)
  if (normal.dot(camera.position.clone().sub(hit.point)) < 0 && !camera.isOrthographicCamera) normal.negate()
  if (normal.dot(new Vector3(0, 0, -1)) > 1 - 1e-9) {
    showLayFlatResult(labels['transform.layFlatAlready'] || 'This face already lies at the bottom')
    return true
  }
  const turned = turnDown(normal, targetMeshes())
  if (!turned) return false
  const part = selectedPart
  // Die Drehung erst sichtbar vorführen (bei gleichförmigen Teilen sähe man sonst nichts), dann in die Datei schreiben;
  // das neu geladene Modell steht genau dort, wo die Vorführung endet
  animateLayFlat(turned.meshes, turned.center, turned.turn, turned.lift, () => {
    host.send({ type: 'transform', part, matrix: turned.matrix })
    showLayFlatResult((labels['transform.layFlatDone'] || 'Turned by {0}° · the face now lies at the bottom').replace('{0}', String(turned.degrees)))
  })
  return true
}

/**
 * Drehung, die [normal] (Szenen-Koordinaten) nach unten bringt, um die Mitte von [meshes]; der tiefste Punkt bleibt auf seiner
 * Höhe. Ergebnis mit der Matrix in Koordinaten der Datei (3×4, zeilenweise) oder null.
 */
function turnDown(normal, meshes) {
  const root = fileRoot()
  if (!root || !meshes.length) return null
  root.updateMatrixWorld(true)
  const down = new Vector3(0, 0, -1)
  const turn = new Quaternion().setFromUnitVectors(normal, down)
  const rotation = new Matrix4().makeRotationFromQuaternion(turn)
  const box = new Box3()
  for (const mesh of meshes) box.expandByObject(mesh)
  if (box.isEmpty()) return null
  const center = box.getCenter(new Vector3())
  let world = new Matrix4().makeTranslation(center.x, center.y, center.z).multiply(rotation).multiply(new Matrix4().makeTranslation(-center.x, -center.y, -center.z))
  // Tiefster Punkt vorher und nachher (genau über alle Ecken, nicht über den gedrehten Umriss)
  let before = Infinity
  let after = Infinity
  const v = new Vector3()
  for (const mesh of meshes) {
    const position = mesh.geometry.attributes.position
    for (let i = 0; i < position.count; i++) {
      v.fromBufferAttribute(position, i).applyMatrix4(mesh.matrixWorld)
      before = Math.min(before, v.z)
      after = Math.min(after, v.applyMatrix4(world).z)
    }
  }
  world = new Matrix4().makeTranslation(0, 0, before - after).multiply(world)
  const file = root.matrixWorld.clone().invert().multiply(world).multiply(root.matrixWorld)
  const e = file.elements
  const matrix = [0, 1, 2].flatMap((r) => [0, 1, 2, 3].map((c) => e[c * 4 + r]))
  const degrees = Math.round((2 * Math.acos(Math.min(1, Math.abs(turn.w))) * 180) / Math.PI)
  return { matrix, meshes, center, turn, lift: before - after, degrees }
}

/** Drehung um [center] mit der Höhenkorrektur [lift] in 450 ms vorführen, danach [done]. */
function animateLayFlat(meshes, center, turn, lift, done) {
  const start = meshes.map((mesh) => ({ mesh, world: mesh.matrixWorld.clone(), auto: mesh.matrixAutoUpdate }))
  const began = performance.now()
  const identity = new Quaternion()
  const step = () => {
    const t = Math.min(1, (performance.now() - began) / 450)
    const eased = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2
    const q = identity.clone().slerp(turn, eased)
    const world = new Matrix4().makeTranslation(center.x, center.y, center.z + lift * eased)
      .multiply(new Matrix4().makeRotationFromQuaternion(q))
      .multiply(new Matrix4().makeTranslation(-center.x, -center.y, -center.z))
    for (const { mesh, world: original } of start) {
      if (!mesh.parent) continue
      mesh.matrixAutoUpdate = false
      mesh.matrix.copy(mesh.parent.matrixWorld.clone().invert().multiply(world).multiply(original))
      mesh.matrixWorldNeedsUpdate = true
    }
    requestRender()
    if (t < 1) requestAnimationFrame(step)
    else done()
  }
  requestAnimationFrame(step)
}

/** Kurze Rückmeldung oben, wo sonst der Hinweis des Klick-Modus steht (3 s). */
function showLayFlatResult(text) {
  clearTimeout(layFlatHintTimer)
  layFlatHint.textContent = text
  layFlatHint.hidden = false
  layFlatHintTimer = setTimeout(() => { if (!layFlat.on) layFlatHint.hidden = true }, 3000)
}

// --- Text auf eine Fläche: Klick auf eine ebene Fläche, die IDE fragt nach dem Text und schreibt ihn in die .scad ---

const faceText = { enabled: false, on: false, marker: null }
const faceTextHint = document.createElement('div')
faceTextHint.className = 'measure-hint top'
faceTextHint.hidden = true
document.body.appendChild(faceTextHint)

/** Die IDE bietet das Werkzeug an (nur in der Vorschau einer .scad, die als Ganzes gezeigt wird). */
function setFaceTextEnabled(enabled) {
  if (faceText.enabled === !!enabled) return
  faceText.enabled = !!enabled
  if (!faceText.enabled) { setFaceText(false); clearFaceText() }
  buildToolbar()
}

function setFaceText(on) {
  if (faceText.on === on) return
  faceText.on = on
  if (on) {
    if (measure.on) toggleMeasure()
    if (layFlat.on) setLayFlat(false)
    clearFaceText()
  }
  faceTextHint.hidden = !on
  faceTextHint.textContent = labels['faceText.hint'] || 'Click the flat face that gets the text · Esc cancels'
  renderer.domElement.style.cursor = on || measure.on ? 'crosshair' : ''
  updateToolbar()
}

/** Hervorhebung der gewählten Fläche weg (Dialog geschlossen oder neues Modell). */
function clearFaceText() {
  if (!faceText.marker) return
  scene.remove(faceText.marker)
  faceText.marker.traverse((child) => { child.geometry?.dispose(); child.material?.dispose() })
  faceText.marker = null
  requestRender()
}

/**
 * Angeklickte Fläche an die IDE: Punkt, Normale nach außen und Randkanten in Koordinaten der Datei. Runde Wände gehen
 * nicht - der Text läge nur auf einem schmalen Streifen auf.
 */
function pickTextFace(hit) {
  if (!hit || hit.faceIndex == null) return
  const net = holeNet()
  const offset = net.offsets.get(hit.object)
  if (offset === undefined) return
  const start = offset + hit.faceIndex
  const wall = fitWall(net, start, hit.point)
  // Ab 25° (weniger als 15 Seiten) gelten die Seiten eines Vielecks als eben: Auf einer achteckigen Dose hat Text Platz
  if (wall.hole?.faces?.size > wall.plane.size && !isFlatSide(net, wall.plane, 25)) {
    faceTextHint.textContent = labels['faceText.round'] || 'This wall is round - click a flat face'
    return
  }
  const { group, boundary } = faceMarker(net, wall.plane)
  clearFaceText()
  faceText.marker = group
  scene.add(group)
  requestRender()
  const toFile = (fileRoot() || model).matrixWorld.clone().invert()
  // Die angeklickte Seite zählt (Netze mit verdrehter Umlaufrichtung) - auch in der orthografischen Ansicht
  const normal = net.normal(start).clone().normalize()
  if (normal.dot(raycaster.ray.direction) > 0) normal.negate()
  normal.transformDirection(toFile)
  const p = new Vector3()
  const edges = []
  for (let i = 0; i < boundary.length; i += 3) edges.push(...p.set(boundary[i], boundary[i + 1], boundary[i + 2]).applyMatrix4(toFile).toArray())
  setFaceText(false)
  host.send({ type: 'faceText', point: hit.point.clone().applyMatrix4(toFile).toArray(), normal: normal.toArray(), edges })
}

function applyTransform(kind, mode, values, position) {
  const root = fileRoot()
  if (!root) return
  root.updateMatrixWorld(true)
  let file
  if (kind === 'rotate' && mode === 'abs') {
    // Absolut (3MF): Drehung des Objekts auf die Zielwinkel setzen, um seine Mitte (in Dateikoordinaten)
    const node = placedNode()
    if (!node) return
    const target = new Quaternion().setFromEuler(new Euler(...values.map((v) => v * Math.PI / 180), 'XYZ'))
    const delta = target.multiply(node.quaternion.clone().invert())
    const centerFile = new Vector3(...position)
    file = new Matrix4().makeTranslation(centerFile.x, centerFile.y, centerFile.z)
      .multiply(new Matrix4().makeRotationFromQuaternion(delta))
      .multiply(new Matrix4().makeTranslation(-centerFile.x, -centerFile.y, -centerFile.z))
  } else {
    let world
    if (kind === 'move') {
      const d = mode === 'abs' ? values.map((v, i) => v - position[i]) : values
      if (d.every((v) => v === 0)) return
      world = new Matrix4().makeTranslation(d[0], d[1], d[2])
    } else {
      const pivot = new Vector3(...position)
      const around = (matrix) => new Matrix4().makeTranslation(pivot.x, pivot.y, pivot.z).multiply(matrix).multiply(new Matrix4().makeTranslation(-pivot.x, -pivot.y, -pivot.z))
      if (kind === 'scale') {
        // values: Faktoren je Achse der Ansicht
        if (values.every((f) => f === 1)) return
        world = around(new Matrix4().makeScale(values[0], values[1], values[2]))
      } else {
        if (values.every((v) => v === 0)) return
        world = around(new Matrix4().makeRotationFromEuler(new Euler(...values.map((v) => v * Math.PI / 180), 'XYZ')))
      }
    }
    // Werte und Umriss sind schon in Koordinaten der Datei
    file = world
  }
  const e = file.elements
  const matrix = [0, 1, 2].flatMap((r) => [0, 1, 2, 3].map((c) => e[c * 4 + r]))
  host.send({ type: 'transform', part: selectedPart, matrix })
}

/** Farbwähler der IDE bewegt sich: Farbe sofort zeigen (null: wieder die aus der Datei). */
function previewColor({ key, color }) {
  const entry = palette?.entries.find((e) => e.key === key)
  for (const material of materialsOf(model)) {
    if (material.userData.paletteKey !== key) continue
    const target = new Color(color || entry?.color || theme.model)
    if (material.userData.original) material.userData.original.color.copy(target)
    if (settings.colors) material.color.copy(target)
  }
  requestRender()
}

// Klick ins Modell (ohne Ziehen, nicht beim Messen) wählt die Farbe des Teils
let partsDown = null
renderer.domElement.addEventListener('pointerdown', (event) => { partsDown = { x: event.clientX, y: event.clientY } })
renderer.domElement.addEventListener('pointerup', (event) => {
  if (!palette || palette.parts === false || measure.on || layFlat.on || faceText.on || !partsDown || event.button !== 0 || !model) return
  const moved = Math.hypot(event.clientX - partsDown.x, event.clientY - partsDown.y)
  partsDown = null
  if (moved > 4) return
  const rect = renderer.domElement.getBoundingClientRect()
  raycaster.setFromCamera(new Vector2(((event.clientX - rect.left) / rect.width) * 2 - 1, -((event.clientY - rect.top) / rect.height) * 2 + 1), camera)
  const hit = raycaster.intersectObject(model, true).find((h) => h.object.visible && (!section.on || clipPlane.distanceToPoint(h.point) >= -1e-6))
  select(hit?.object.name || null)
})

window.scadSphere = { setFaceTextEnabled, clearFaceText, setSplitConnector, toggleSplitCut, suggestOrientations, proposeBedCuts, describe, recordTurntable, recordAnimation, setPrintActions, setSplit, computeSplit, requestSplit, setDimensions, keepMeasure, clearKept, setCaret, load, setTools, setTheme, setStatus, showEmpty, setMessages, expandMessages, fit, snapshot, state, setBed, setSection, setMeasure, setAnimation, setPalette, previewColor, selectPart, openTransform, setPrint }

if (init.theme) setTheme(init.theme)
else scene.background = new Color('#f7f8fa')
buildToolbar()
resize()
updateGrid()
host.send({ type: 'ready' })
