import { createRouter, createWebHistory } from 'vue-router';
import { initializeSession } from '../auth/session';

export const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: '/login', name: 'login', component: () => import('../views/AuthView.vue'), meta: { public: true } },
    {
      path: '/',
      component: () => import('../layouts/MainLayout.vue'),
      children: [
        { path: '', redirect: '/workbench' },
        { path: 'messages', name: 'messages', component: () => import('../views/MessagesView.vue'), meta: { label: '消息', requiresAuth: true } },
        { path: 'mail', name: 'mail', component: () => import('../views/MailView.vue'), meta: { label: '邮件', requiresAuth: true } },
        { path: 'workbench', name: 'workbench', component: () => import('../views/WorkbenchView.vue'), meta: { label: '工作台', public: true } },
        { path: 'modules/:moduleId', name: 'module', component: () => import('../views/ModuleView.vue'), meta: { standalone: true, requiresAuth: true } },
      ],
    },
    { path: '/:pathMatch(.*)*', redirect: '/workbench' },
  ],
});

router.beforeEach(async (to) => {
  const authenticated = await initializeSession();
  if (to.name === 'login') {
    if (!authenticated) return true;
    const redirect = typeof to.query.redirect === 'string' && to.query.redirect.startsWith('/') && !to.query.redirect.startsWith('//')
      ? to.query.redirect
      : '/workbench';
    return redirect;
  }
  if (to.meta.requiresAuth && !authenticated) return { name: 'login', query: { redirect: to.fullPath } };
  return true;
});
