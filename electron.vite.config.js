import fs from 'node:fs';
import { resolve } from 'path';
import { defineConfig } from 'electron-vite';

export default defineConfig(({ command, mode }) => {
    fs.rmSync('dist-electron', { recursive: true, force: true });
    const isProduction = mode === 'production' || command === 'build';
    return {
        esbuild: {
            // Strip `console`/`debugger` only in production builds (keep them during dev).
            drop: isProduction ? ['console', 'debugger'] : []
        },
        main: {
            build: {
                externalizeDeps: false,
                minify: isProduction,
                rollupOptions: {
                    input: {
                        main: resolve(__dirname, 'src/main/main.js')
                    }
                }
            }
        },
        preload: {
            build: {
                minify: isProduction,
                rollupOptions: {
                    input: {
                        preload: resolve(__dirname, 'src/preload/preload.js')
                    }
                }
            }
        },
        renderer: {
            // plugins: [externalizeDepsPlugin()],
            build: {
                minify: isProduction,
                rollupOptions: {
                    input: {
                        main: resolve(__dirname, 'src/renderer/index.html'),
                        help: resolve(__dirname, 'src/renderer/help.html'),
                        editor: resolve(__dirname, 'src/renderer/editor.html'),
                        profileEditor: resolve(__dirname, 'src/renderer/profile-editor.html'),
                        urlTool: resolve(__dirname, 'src/renderer/url-tool.html'),
                        requestConsole: resolve(__dirname, 'src/renderer/console.html'),
                        profileViewer: resolve(__dirname, 'src/renderer/profile-viewer.html')
                    }
                }
            }
        }
    };
});
