import { ACESFilmicToneMapping, AnimationMixer, Box3, PMREMGenerator, PerspectiveCamera, Scene, Timer, Vector3, WebGLRenderer } from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'
import { $ } from '../ui.js'

export async function model(cfg) {
  const gltf = await new GLTFLoader().loadAsync(`${cfg.path}?raw=1`)
  const renderer = new WebGLRenderer({ antialias: true, alpha: true })
  renderer.toneMapping = ACESFilmicToneMapping
  const scene = new Scene()
  scene.environment = new PMREMGenerator(renderer).fromScene(new RoomEnvironment(), 0.04).texture
  scene.add(gltf.scene)

  const box = new Box3().setFromObject(gltf.scene)
  const size = box.getSize(new Vector3()), center = box.getCenter(new Vector3())
  const reach = size.length() || 1
  const camera = new PerspectiveCamera(35, 1, reach / 100, reach * 40)
  // Far enough that the whole object fits, also on a tall phone screen.
  const stage = $('stage')
  const away = reach * 1.75 * Math.max(1, 0.8 * stage.clientHeight / stage.clientWidth)
  camera.position.copy(center).add(new Vector3(0.75, 0.42, 1).normalize().multiplyScalar(away))
  const canvas = renderer.domElement
  stage.replaceChildren(canvas)
  const controls = new OrbitControls(camera, canvas)
  controls.target.copy(center)
  controls.enableDamping = true

  let triangles = 0
  gltf.scene.traverse((o) => { const g = o.geometry; if (g) triangles += (g.index ? g.index.count : g.attributes.position.count) / 3 })
  $('fact').textContent = `${Math.round(triangles).toLocaleString()} triangles`

  const mixer = gltf.animations.length ? new AnimationMixer(gltf.scene) : undefined
  if (mixer) mixer.clipAction(gltf.animations[0]).play()
  const timer = new Timer()
  // Draw only while something moves.
  let queued = false
  const ask = () => { if (!queued) { queued = true; requestAnimationFrame(frame) } }
  const frame = () => {
    queued = false
    timer.update()
    mixer?.update(timer.getDelta())
    const moving = controls.update()
    renderer.render(scene, camera)
    if (moving || (mixer && !document.hidden)) ask()
  }
  controls.addEventListener('change', ask)
  document.addEventListener('visibilitychange', ask)
  new ResizeObserver(() => {
    const w = canvas.parentElement.clientWidth, h = canvas.parentElement.clientHeight
    renderer.setPixelRatio(Math.min(2, devicePixelRatio))
    renderer.setSize(w, h, false)
    camera.aspect = w / h
    camera.updateProjectionMatrix()
    ask()
  }).observe(stage)
}
