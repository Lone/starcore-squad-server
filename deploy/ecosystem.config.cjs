module.exports = {
  apps: [
    {
      name: 'xhqb-server',
      script: 'dist/index.js',
      cwd: '/opt/xhqb/ant-server',
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      watch: false,
      max_memory_restart: '512M',
      env: {
        NODE_ENV: 'production',
        PORT: 3100,
        HOST: '127.0.0.1',
      },
    },
  ],
};
