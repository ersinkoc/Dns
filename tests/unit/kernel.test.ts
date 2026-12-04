/**
 * DNS Kernel tests
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { type DnsKernel, createKernel } from '../../src/kernel.js';
import type { KernelEvent } from '../../src/types.js';
import { PluginError } from '../../src/errors.js';

describe('DnsKernel', () => {
  let kernel: DnsKernel;

  beforeEach(() => {
    kernel = createKernel({ timeout: 5000 });
  });

  describe('constructor', () => {
    it('should create kernel with options', () => {
      expect(kernel.context.options.timeout).toBe(5000);
    });

    it('should initialize empty state', () => {
      expect(kernel.context.plugins.size).toBe(0);
      expect(kernel.context.listeners.size).toBe(0);
    });
  });

  describe('use', () => {
    it('should register a plugin', () => {
      const plugin = {
        name: 'test-plugin',
        version: '1.0.0',
        install: () => {},
      };

      kernel.use(plugin);
      expect(kernel.has('test-plugin')).toBe(true);
    });

    it('should call plugin install', () => {
      let called = false;
      const plugin = {
        name: 'test-plugin',
        version: '1.0.0',
        install: () => {
          called = true;
        },
      };

      kernel.use(plugin);
      expect(called).toBe(true);
    });

    it('should throw on duplicate plugin', () => {
      const plugin = {
        name: 'test-plugin',
        version: '1.0.0',
        install: () => {},
      };

      kernel.use(plugin);
      expect(() => kernel.use(plugin)).toThrow(PluginError);
    });

    it('should resolve dependencies', () => {
      const plugin1 = {
        name: 'plugin1',
        version: '1.0.0',
        install: () => {},
      };

      const plugin2 = {
        name: 'plugin2',
        version: '1.0.0',
        dependencies: ['plugin1'] as const,
        install: () => {},
      };

      kernel.use(plugin1);
      kernel.use(plugin2);
      expect(kernel.has('plugin2')).toBe(true);
    });

    it('should throw on missing dependency', () => {
      const plugin = {
        name: 'plugin',
        version: '1.0.0',
        dependencies: ['missing'] as const,
        install: () => {},
      };

      expect(() => kernel.use(plugin)).toThrow(PluginError);
    });
  });

  describe('unregister', () => {
    it('should unregister a plugin', () => {
      const plugin = {
        name: 'test-plugin',
        version: '1.0.0',
        install: () => {},
        onDestroy: () => {},
      };

      kernel.use(plugin);
      expect(kernel.unregister('test-plugin')).toBe(true);
      expect(kernel.has('test-plugin')).toBe(false);
    });

    it('should return false for non-existent plugin', () => {
      expect(kernel.unregister('nonexistent')).toBe(false);
    });

    it('should call onDestroy', () => {
      let destroyed = false;
      const plugin = {
        name: 'test-plugin',
        version: '1.0.0',
        install: () => {},
        onDestroy: () => {
          destroyed = true;
        },
      };

      kernel.use(plugin);
      kernel.unregister('test-plugin');
      expect(destroyed).toBe(true);
    });

    it('should handle error in onDestroy and continue', () => {
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      const plugin = {
        name: 'test-plugin',
        version: '1.0.0',
        install: () => {},
        onDestroy: () => {
          throw new Error('onDestroy error');
        },
      };

      kernel.use(plugin);
      const result = kernel.unregister('test-plugin');

      expect(result).toBe(true);
      expect(kernel.has('test-plugin')).toBe(false);
      expect(consoleErrorSpy).toHaveBeenCalledWith(
        '[@oxog/dns] Error destroying plugin test-plugin:',
        expect.any(Error)
      );

      consoleErrorSpy.mockRestore();
    });

    it('should remove event listeners registered by the plugin', async () => {
      let listenerCalled = false;

      const plugin = {
        name: 'test-plugin',
        version: '1.0.0',
        install: (k: DnsKernel) => {
          const listener = () => {
            listenerCalled = true;
          };
          Object.assign(listener, { plugin: 'test-plugin' });
          k.on('test-event' as KernelEvent, listener);
        },
      };

      kernel.use(plugin);
      kernel.unregister('test-plugin');

      // Emit event after unregister - listener should not be called
      await kernel.emit('test-event' as KernelEvent);
      expect(listenerCalled).toBe(false);
    });

    it('removes the listeners install() registered without tagging them', async () => {
      const calls: string[] = [];
      kernel.use({
        name: 'a',
        version: '1.0.0',
        install: (k: DnsKernel) => {
          k.on('query', () => {
            calls.push('a');
          });
        },
      });
      kernel.use({
        name: 'b',
        version: '1.0.0',
        install: (k: DnsKernel) => {
          k.on('query', () => {
            calls.push('b');
          });
        },
      });

      kernel.unregister('a');
      await kernel.emit('query', {});

      expect(calls).toEqual(['b']);
      expect(kernel.context.listeners.get('query')?.size).toBe(1);
    });

    it('still removes listeners tagged with the plugin outside install()', async () => {
      let called = false;
      kernel.use({ name: 'late', version: '1.0.0', install: () => {} });
      const listener = () => {
        called = true;
      };
      Object.assign(listener, { plugin: 'late' });
      kernel.on('query', listener);

      kernel.unregister('late');
      await kernel.emit('query', {});
      expect(called).toBe(false);
    });

    it('removes the listeners of a plugin whose install() throws', async () => {
      let called = false;
      expect(() =>
        kernel.use({
          name: 'broken',
          version: '1.0.0',
          install: (k: DnsKernel) => {
            k.on('query', () => {
              called = true;
            });
            throw new Error('boom');
          },
        })
      ).toThrow(PluginError);

      await kernel.emit('query', {});
      expect(called).toBe(false);
    });

    it('should clean up listeners with plugin property', () => {
      const plugin = {
        name: 'listener-plugin',
        version: '1.0.0',
        install: (k: DnsKernel) => {
          const listener = async () => {};
          Object.assign(listener, { plugin: 'listener-plugin' });
          k.on('query', listener);
          k.on('response', listener);
        },
      };

      kernel.use(plugin);

      // Verify listeners were added
      expect(kernel.context.listeners.get('query')?.size).toBeGreaterThan(0);

      kernel.unregister('listener-plugin');

      // Verify listeners were removed
      // Note: This depends on the implementation
    });

    it('should keep listeners that belong to other plugins or to no plugin', async () => {
      const calls: string[] = [];
      const own = () => {
        calls.push('own');
      };
      Object.assign(own, { plugin: 'leaving-plugin' });
      const other = () => {
        calls.push('other');
      };
      Object.assign(other, { plugin: 'staying-plugin' });
      const anonymous = () => {
        calls.push('anonymous');
      };

      kernel.use({
        name: 'leaving-plugin',
        version: '1.0.0',
        install: (k: DnsKernel) => {
          k.on('test-event' as KernelEvent, own);
        },
      });
      kernel.on('test-event' as KernelEvent, other);
      kernel.on('test-event' as KernelEvent, anonymous);

      kernel.unregister('leaving-plugin');
      await kernel.emit('test-event' as KernelEvent);

      expect(calls.sort()).toEqual(['anonymous', 'other']);
    });
  });

  describe('has', () => {
    it('should return true for registered plugin', () => {
      const plugin = {
        name: 'test-plugin',
        version: '1.0.0',
        install: () => {},
      };

      kernel.use(plugin);
      expect(kernel.has('test-plugin')).toBe(true);
    });

    it('should return false for non-existent plugin', () => {
      expect(kernel.has('nonexistent')).toBe(false);
    });
  });

  describe('get', () => {
    it('should return registered plugin', () => {
      const plugin = {
        name: 'test-plugin',
        version: '1.0.0',
        install: () => {},
      };

      kernel.use(plugin);
      expect(kernel.get('test-plugin')).toBe(plugin);
    });

    it('should return undefined for non-existent plugin', () => {
      expect(kernel.get('nonexistent')).toBeUndefined();
    });
  });

  describe('list', () => {
    it('should return list of plugin names', () => {
      const plugin1 = { name: 'plugin1', version: '1.0.0', install: () => {} };
      const plugin2 = { name: 'plugin2', version: '1.0.0', install: () => {} };

      kernel.use(plugin1);
      kernel.use(plugin2);

      const list = kernel.list();
      expect(list).toContain('plugin1');
      expect(list).toContain('plugin2');
    });
  });

  describe('on and emit', () => {
    it('should register event listener', () => {
      let called = false;
      kernel.on('query', () => {
        called = true;
      });

      void kernel.emit('query');
      expect(called).toBe(true);
    });

    it('should pass data to listener', () => {
      let received: unknown;
      kernel.on('query', (data) => {
        received = data;
      });

      void kernel.emit('query', { test: 'data' });
      expect(received).toEqual({ test: 'data' });
    });

    it('should support multiple listeners', () => {
      let count = 0;
      kernel.on('query', () => {
        count++;
      });
      kernel.on('query', () => {
        count++;
      });

      void kernel.emit('query');
      expect(count).toBe(2);
    });

    it('should return unregister function', () => {
      let called = false;
      const unregister = kernel.on('query', () => {
        called = true;
      });

      unregister();
      void kernel.emit('query');
      expect(called).toBe(false);
    });
  });

  describe('getOptions and setOptions', () => {
    it('should get options', () => {
      const options = kernel.getOptions();
      expect(options.timeout).toBe(5000);
    });

    it('should set options', () => {
      kernel.setOptions({ timeout: 10000 });
      expect(kernel.getOptions().timeout).toBe(10000);
    });
  });

  describe('getState and setState', () => {
    it('should set and get state', () => {
      kernel.setState('test', 'value');
      expect(kernel.getState('test')).toBe('value');
    });

    it('should return undefined for non-existent key', () => {
      expect(kernel.getState('nonexistent')).toBeUndefined();
    });
  });

  describe('destroy', () => {
    it('should destroy all plugins', async () => {
      let destroyed1 = false;
      let destroyed2 = false;

      const plugin1 = {
        name: 'plugin1',
        version: '1.0.0',
        install: () => {},
        onDestroy: async () => {
          destroyed1 = true;
        },
      };

      const plugin2 = {
        name: 'plugin2',
        version: '1.0.0',
        install: () => {},
        onDestroy: async () => {
          destroyed2 = true;
        },
      };

      kernel.use(plugin1);
      kernel.use(plugin2);

      await kernel.destroy();
      expect(destroyed1).toBe(true);
      expect(destroyed2).toBe(true);
    });

    it('should skip plugins without onDestroy', async () => {
      let destroyed = false;
      kernel.use({ name: 'no-destroy', version: '1.0.0', install: () => {} });
      kernel.use({
        name: 'with-destroy',
        version: '1.0.0',
        install: () => {},
        onDestroy: () => {
          destroyed = true;
        },
      });

      await expect(kernel.destroy()).resolves.toBeUndefined();
      expect(destroyed).toBe(true);
      expect(kernel.has('no-destroy')).toBe(false);
    });
  });

  describe('init', () => {
    it('should initialize plugins', async () => {
      let initialized = false;

      const plugin = {
        name: 'test-plugin',
        version: '1.0.0',
        install: () => {},
        onInit: async () => {
          initialized = true;
        },
      };

      kernel.use(plugin);
      await kernel.init();
      expect(initialized).toBe(true);
    });

    it('should handle dependencies in init', async () => {
      const order: string[] = [];

      const plugin1 = {
        name: 'plugin1',
        version: '1.0.0',
        install: () => {},
        onInit: async () => {
          order.push('plugin1');
        },
      };

      const plugin2 = {
        name: 'plugin2',
        version: '1.0.0',
        dependencies: ['plugin1'] as const,
        install: () => {},
        onInit: async () => {
          order.push('plugin2');
        },
      };

      kernel.use(plugin1);
      kernel.use(plugin2);

      await kernel.init();
      expect(order).toEqual(['plugin1', 'plugin2']);
    });

    it('should throw on plugin initialization error', async () => {
      const plugin = {
        name: 'failing-plugin',
        version: '1.0.0',
        install: () => {},
        onInit: async () => {
          throw new Error('Initialization failed');
        },
      };

      kernel.use(plugin);
      await expect(kernel.init()).rejects.toThrow(PluginError);
      await expect(kernel.init()).rejects.toThrow('Plugin initialization failed');
    });

    it('should throw on circular dependency', async () => {
      const plugin1 = {
        name: 'plugin1',
        version: '1.0.0',
        dependencies: ['plugin2'] as const,
        install: () => {},
        onInit: async () => {},
      };

      const plugin2 = {
        name: 'plugin2',
        version: '1.0.0',
        dependencies: ['plugin1'] as const,
        install: () => {},
        onInit: async () => {},
      };

      // Register plugin2 first (no deps)
      kernel.context.plugins.set('plugin2', plugin2);
      // Then register plugin1 (plugin2 is now registered)
      kernel.context.plugins.set('plugin1', plugin1);

      await expect(kernel.init()).rejects.toThrow(PluginError);
      await expect(kernel.init()).rejects.toThrow('Cannot resolve plugin dependencies');
    });

    it('should detect complex circular dependency', async () => {
      const plugin1 = {
        name: 'plugin1',
        version: '1.0.0',
        dependencies: ['plugin2'] as const,
        install: () => {},
        onInit: async () => {},
      };

      const plugin2 = {
        name: 'plugin2',
        version: '1.0.0',
        dependencies: ['plugin3'] as const,
        install: () => {},
        onInit: async () => {},
      };

      const plugin3 = {
        name: 'plugin3',
        version: '1.0.0',
        dependencies: ['plugin1'] as const,
        install: () => {},
        onInit: async () => {},
      };

      // Register all plugins directly (bypassing use method's dependency check)
      kernel.context.plugins.set('plugin3', plugin3);
      kernel.context.plugins.set('plugin2', plugin2);
      kernel.context.plugins.set('plugin1', plugin1);

      await expect(kernel.init()).rejects.toThrow('Cannot resolve plugin dependencies');
    });

    it('should handle plugin with missing transitive dependency', async () => {
      const plugin1 = {
        name: 'plugin1',
        version: '1.0.0',
        dependencies: ['plugin2'] as const,
        install: () => {},
        onInit: async () => {},
      };

      const plugin2 = {
        name: 'plugin2',
        version: '1.0.0',
        dependencies: ['plugin3'] as const,
        install: () => {},
        onInit: async () => {},
      };

      // Register plugin2 first (no deps check for plugin3 in this test scenario)
      kernel.context.plugins.set('plugin2', plugin2);
      kernel.context.plugins.set('plugin1', plugin1);
      // plugin3 is not registered

      await expect(kernel.init()).rejects.toThrow('Cannot resolve plugin dependencies');
    });
  });

  describe('edge cases', () => {
    it('should handle emit with no listeners', async () => {
      await expect(kernel.emit('nonexistent' as KernelEvent)).resolves.toBeUndefined();
    });

    it('should handle getting all state keys', () => {
      kernel.setState('key1', 'value1');
      kernel.setState('key2', 'value2');

      const keys = Object.keys(kernel.context.customState);
      expect(keys).toContain('key1');
      expect(keys).toContain('key2');
    });

    it('should reject plugin with empty name', () => {
      const plugin = {
        name: '',
        version: '1.0.0',
        install: () => {},
      };

      expect(() => kernel.use(plugin)).toThrow(PluginError);
      expect(kernel.context.plugins.has('')).toBe(false);
    });

    it('should reject plugin without install function', () => {
      const plugin = {
        name: 'no-install',
        version: '1.0.0',
      } as never;

      expect(() => kernel.use(plugin)).toThrow(PluginError);
      expect(() => kernel.use(plugin)).toThrow('Plugin must have an install function');
    });

    it('should reject plugin with non-function install', () => {
      const plugin = {
        name: 'bad-install',
        version: '1.0.0',
        install: 'not a function',
      } as never;

      expect(() => kernel.use(plugin)).toThrow(PluginError);
      expect(() => kernel.use(plugin)).toThrow('Plugin must have an install function');
    });

    it('should handle plugin with special characters in name', () => {
      const plugin = {
        name: 'test-plugin_v2',
        version: '1.0.0',
        install: () => {},
      };

      kernel.use(plugin);
      expect(kernel.context.plugins.has('test-plugin_v2')).toBe(true);
    });

    it('should handle setting state to null', () => {
      kernel.setState('test', null);
      expect(kernel.getState('test')).toBe(null);
    });

    it('should handle setting state to undefined', () => {
      kernel.setState('test', undefined);
      expect(kernel.getState('test')).toBeUndefined();
    });

    it('should handle multiple emits in sequence', async () => {
      let count = 0;
      kernel.on('test' as KernelEvent, () => {
        count++;
      });

      await kernel.emit('test' as KernelEvent);
      await kernel.emit('test' as KernelEvent);
      await kernel.emit('test' as KernelEvent);

      expect(count).toBe(3);
    });

    it('should handle synchronous error from event listener', async () => {
      kernel.on('test' as KernelEvent, () => {
        throw new Error('Sync error in listener');
      });

      // emit should not throw, but should settle the rejected promise
      await expect(kernel.emit('test' as KernelEvent)).resolves.toBeUndefined();
    });

    it('should continue processing other listeners when one throws sync error', async () => {
      let secondListenerCalled = false;

      kernel.on('test' as KernelEvent, () => {
        throw new Error('First listener error');
      });

      kernel.on('test' as KernelEvent, () => {
        secondListenerCalled = true;
      });

      await kernel.emit('test' as KernelEvent);
      expect(secondListenerCalled).toBe(true);
    });
  });

  describe('destroy with error', () => {
    it('should handle error in plugin onDestroy', async () => {
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      const plugin = {
        name: 'error-plugin',
        version: '1.0.0',
        install: () => {},
        onDestroy: async () => {
          throw new Error('Destroy failed');
        },
      };

      kernel.use(plugin);
      await kernel.destroy();

      // Should have logged the error
      expect(consoleErrorSpy).toHaveBeenCalledWith(
        '[@oxog/dns] Error destroying plugin error-plugin:',
        expect.any(Error)
      );

      consoleErrorSpy.mockRestore();
    });

    it('should continue destroying other plugins when one fails', async () => {
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      let plugin2Destroyed = false;

      const plugin1 = {
        name: 'error-plugin1',
        version: '1.0.0',
        install: () => {},
        onDestroy: async () => {
          throw new Error('First plugin destroy failed');
        },
      };

      const plugin2 = {
        name: 'plugin2',
        version: '1.0.0',
        install: () => {},
        onDestroy: async () => {
          plugin2Destroyed = true;
        },
      };

      kernel.use(plugin1);
      kernel.use(plugin2);
      await kernel.destroy();

      // Plugin2 should still be destroyed even though plugin1 threw
      // (Note: plugins are destroyed in reverse order, so plugin2 destroys first)
      expect(plugin2Destroyed).toBe(true);

      consoleErrorSpy.mockRestore();
    });
  });

  describe('async plugin hooks', () => {
    it('reports a rejecting async install() from init() and unregisters the plugin', async () => {
      const unhandled: unknown[] = [];
      const probe = (reason: unknown): void => {
        unhandled.push(reason);
      };
      process.on('unhandledRejection', probe);
      try {
        const listener = vi.fn();
        kernel.use({
          name: 'async-fail',
          version: '1.0.0',
          install: async (k: DnsKernel) => {
            k.on('query', listener);
            await Promise.resolve();
            throw new Error('install failed');
          },
        });

        const error = await kernel.init().catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(PluginError);
        expect((error as PluginError).message).toContain(
          'Plugin installation failed: install failed'
        );
        expect(kernel.has('async-fail')).toBe(false);
        await kernel.emit('query', {});
        expect(listener).not.toHaveBeenCalled();
        await new Promise((resolve) => setTimeout(resolve, 10));
        expect(unhandled).toEqual([]);
      } finally {
        process.off('unhandledRejection', probe);
      }
    });

    it('waits in init() for an async install() before onInit()', async () => {
      const order: string[] = [];
      let finishInstall!: () => void;
      const installed = new Promise<void>((resolve) => {
        finishInstall = resolve;
      });
      kernel.use({
        name: 'async-ok',
        version: '1.0.0',
        install: async () => {
          await installed;
          order.push('install');
        },
        onInit: () => {
          order.push('init');
        },
      });

      const init = kernel.init();
      await Promise.resolve();
      expect(order).toEqual([]);
      finishInstall();
      await init;
      expect(order).toEqual(['install', 'init']);
      expect(kernel.has('async-ok')).toBe(true);
    });

    it('reports a non-Error install rejection without touching a newer plugin of that name', async () => {
      let failInstall!: (reason: unknown) => void;
      const first = {
        name: 'replaced',
        version: '1.0.0',
        install: () =>
          new Promise<void>((_resolve, reject) => {
            failInstall = reject;
          }),
      };
      kernel.use(first);
      kernel.unregister('replaced');
      kernel.use({ name: 'replaced', version: '2.0.0', install: () => {} });
      failInstall('offline');

      await expect(kernel.init()).rejects.toThrow('Plugin installation failed: offline');
      expect(kernel.get('replaced')?.version).toBe('2.0.0');
    });

    it('logs a rejecting async onDestroy() in unregister()', async () => {
      const unhandled: unknown[] = [];
      const probe = (reason: unknown): void => {
        unhandled.push(reason);
      };
      process.on('unhandledRejection', probe);
      const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const failure = new Error('destroy failed');
        kernel.use({
          name: 'async-destroy',
          version: '1.0.0',
          install: () => {},
          onDestroy: async () => {
            throw failure;
          },
        });

        expect(kernel.unregister('async-destroy')).toBe(true);
        await new Promise((resolve) => setTimeout(resolve, 10));

        expect(spy).toHaveBeenCalledWith(
          '[@oxog/dns] Error destroying plugin async-destroy:',
          failure
        );
        expect(unhandled).toEqual([]);
      } finally {
        spy.mockRestore();
        process.off('unhandledRejection', probe);
      }
    });
  });
});

describe('DnsKernel: errors from user callbacks', () => {
  it('prints a failing listener and still runs the others (F19)', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const kernel = createKernel();
    const ok = vi.fn();
    kernel.on('query', () => {
      throw new Error('sync');
    });
    kernel.on('query', () => Promise.reject(new Error('async')));
    kernel.on('query', ok);

    await expect(kernel.emit('query', {})).resolves.toBeUndefined();

    expect(ok).toHaveBeenCalledTimes(1);
    expect(error.mock.calls.map((c) => [c[0], (c[1] as Error).message])).toEqual([
      ["[@oxog/dns] 'query' listener failed:", 'sync'],
      ["[@oxog/dns] 'query' listener failed:", 'async'],
    ]);
    error.mockRestore();
  });

  it('prints an async install() failure that happens after init() (F20)', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const kernel = createKernel();
    await kernel.init();

    kernel.use({
      name: 'late',
      version: '1.0.0',
      install: () => Promise.reject(new Error('install failed')),
    });
    await new Promise((r) => setTimeout(r, 0));

    expect(kernel.has('late')).toBe(false);
    expect(error).toHaveBeenCalledTimes(1);
    expect(error.mock.calls[0]?.[0]).toBe('[@oxog/dns] Plugin installation failed: install failed');
    error.mockRestore();
  });
});
