import { Link } from '@tanstack/react-router';
import { Archive, Boxes, GitFork, Layers, LayoutDashboard, Server, ServerCog } from 'lucide-react';
import logo from '../assets/logo.svg';
import type { Model } from '../features/inventory/inventory.ts';

export const pages = [
  { to: '/', text: '概览', icon: LayoutDashboard },
  { to: '/hosts', text: '主机管理', icon: ServerCog },
  { to: '/services', text: '逻辑服务', icon: Boxes },
  { to: '/instances', text: '服务实例', icon: Layers },
  { to: '/dependencies', text: '依赖关系', icon: GitFork },
  { to: '/backups', text: '备份管理', icon: Archive },
] as const;

export function Navigation({ data, close }: { data?: Model; close?: () => void }) {
  return (
    <div className="flex h-full flex-col bg-card">
      <Link to="/" onClick={close} className="flex h-16 shrink-0 items-center gap-2.5 px-6">
        <img src={logo} alt="" className="size-8" />
        <span className="text-xl font-bold tracking-tight">InfraHub</span>
      </Link>
      <nav className="min-h-0 flex-1 overflow-auto px-3 py-6">
        <h2 className="nav-title">工作区</h2>
        {pages.map(({ to, text, icon: Icon }) => (
          <Link
            key={to}
            to={to}
            onClick={close}
            activeOptions={{ exact: true }}
            className="nav-item"
          >
            <Icon />
            {text}
          </Link>
        ))}
        {data && (
          <>
            <h2 className="nav-title mt-9 flex items-center gap-2">
              主机
              <span className="min-w-5 rounded-full bg-muted px-1.5 text-center text-[11px] leading-5 tabular-nums">
                {data.hosts.length}
              </span>
            </h2>
            {data.hosts.map((target) => (
              <Link
                key={target}
                to="/hosts/$target"
                params={{ target }}
                className="nav-item h-auto min-h-10 py-2"
                onClick={close}
              >
                <Server aria-hidden="true" />
                <span className="min-w-0 wrap-anywhere">{target}</span>
              </Link>
            ))}
          </>
        )}
      </nav>
      <div className="mx-4 border-t px-2 py-5">
        <div className="text-sm font-medium">本地控制台</div>
        <div className="mt-1 text-xs text-secondary">主机管理 · 检查与部署</div>
      </div>
    </div>
  );
}
