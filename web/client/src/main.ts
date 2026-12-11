import { createApp } from 'vue';
import { createPinia } from 'pinia';
import App from './App.vue';
import { router } from './router';
import { setAuthExpiredHandler } from './api/http';
import { useAuthStore } from './stores/auth';
import { useToastStore } from './stores/toast';

import './styles/tokens.css';
import './styles/base.css';

const app = createApp(App);
app.use(createPinia());
app.use(router);

/*
 * 任何接口返回 401（登录态已失效）时的统一处理：清掉本地登录态 + 跳登录页。
 * 以前只靠每个调用点自己弹一句红字，顶栏还显示着"已登录"—— 用户看到的是"点了没反应"。
 */
setAuthExpiredHandler(() => {
    useAuthStore().invalidate();
    const current = router.currentRoute.value;
    if (current.path === '/login') return;
    useToastStore().error('登录已失效，请重新登录');
    void router.push({ path: '/login', query: { next: current.fullPath } });
});

app.mount('#app');
