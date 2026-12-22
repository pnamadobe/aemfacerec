import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';

const RouterContext = createContext({ path: '/', navigate: () => {} });

function normalizeHashPath(rawHash) {
  const cleaned = String(rawHash || '')
    .replace(/^#/, '')
    .split('?')[0]
    .replace(/^\/+/, '');
  return cleaned;
}

export function HashRouter({ children }) {
  const [path, setPath] = useState(() =>
    typeof window !== 'undefined' ? normalizeHashPath(window.location.hash) : ''
  );

  useEffect(() => {
    const onHashChange = () => setPath(normalizeHashPath(window.location.hash));
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  const navigate = useCallback((to) => {
    const clean = String(to || '').replace(/^\/+/, '');
    if (typeof window !== 'undefined') {
      window.location.hash = `#/${clean}`;
    }
    setPath(clean);
  }, []);

  return React.createElement(RouterContext.Provider, { value: { path, navigate } }, children);
}

export function MemoryRouter({ initialPath = '', children }) {
  const [path, setPath] = useState(() => normalizeHashPath(initialPath));
  const navigate = useCallback((to) => {
    setPath(String(to || '').replace(/^\/+/, ''));
  }, []);
  return React.createElement(RouterContext.Provider, { value: { path, navigate } }, children);
}

export function Routes({ children }) {
  const { path } = useContext(RouterContext);
  const items = React.Children.toArray(children);
  for (const child of items) {
    if (!child || !child.props) continue;
    const { index, path: routePath, element } = child.props;
    if (index && (!path || path === '/')) {
      return element || null;
    }
    if (routePath && normalizeHashPath(routePath) === path) {
      return element || null;
    }
  }
  const fallback = items.find((c) => c && c.props && c.props.index);
  return fallback?.props?.element || null;
}

export function Route() {
  return null;
}

export function useNavigate() {
  return useContext(RouterContext).navigate;
}
