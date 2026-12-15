import { createApp } from 'vue'
import { createPinia } from 'pinia'
import router from './router'
import App from './App.vue'
import './styles/global.css'
import { useAppStore } from './stores/app'
import { registerPwa } from './utils/pwa'
import { registerViewportSync } from './utils/viewport'

const app = createApp(App)
const pinia = createPinia()

app.use(pinia)
app.use(router)
registerViewportSync()
registerPwa(useAppStore(pinia))

// Preserve the early reader color while the initial route chunk loads.
void router.isReady().then(() => app.mount('#app'))
