/**
 * Widely used npm packages, used to spot lookalike names (typosquats) and to suggest
 * "did you mean" for names that don't exist. Not exhaustive: any package with enough
 * weekly downloads is trusted anyway (Policy.lookalikeTrustedDownloads).
 */
export const NPM_POPULAR: ReadonlySet<string> = new Set([
  // frameworks and UI
  'react', 'react-dom', 'react-native', 'react-router', 'react-router-dom', 'react-redux',
  'react-scripts', 'react-icons', 'react-hook-form', 'react-i18next', 'react-bootstrap',
  'vue', 'vue-router', 'vuex', 'pinia', 'nuxt', 'next', 'svelte', 'preact', 'solid-js', 'lit',
  'angular', '@angular/core', '@angular/common', '@angular/router', 'ember-source', 'backbone',
  'jquery', 'bootstrap', 'tailwindcss', 'postcss', 'autoprefixer', 'sass', 'less',
  'styled-components', '@emotion/react', '@emotion/styled', 'classnames', 'clsx',
  'framer-motion', 'lucide-react', '@mui/material', 'antd', '@chakra-ui/react',
  'semantic-ui-react', 'three', 'd3', 'chart.js', 'echarts', 'leaflet', 'mapbox-gl',
  'gatsby', 'astro', 'electron', 'electron-builder', 'expo', 'swr', 'formik',
  '@tanstack/react-query', 'redux', '@reduxjs/toolkit', 'mobx', 'zustand', 'immer', 'rxjs',
  // servers, http, data
  'express', 'koa', 'fastify', 'hono', '@hapi/hapi', '@nestjs/core', '@nestjs/common',
  'body-parser', 'cookie-parser', 'cors', 'helmet', 'morgan', 'multer', 'express-session',
  'compression', 'http-proxy', 'http-proxy-middleware', 'axios', 'node-fetch', 'got',
  'superagent', 'request', 'ws', 'socket.io', 'socket.io-client', 'graphql',
  '@apollo/client', 'apollo-server', 'mongoose', 'mongodb', 'mysql', 'mysql2', 'pg',
  'sequelize', 'typeorm', 'prisma', '@prisma/client', 'knex', 'redis', 'ioredis', 'sqlite3',
  'better-sqlite3', 'jsonwebtoken', 'jose', 'bcrypt', 'bcryptjs', 'argon2', 'passport',
  'nodemailer', 'stripe', 'twilio', 'firebase', 'firebase-admin', 'aws-sdk',
  '@aws-sdk/client-s3', 'googleapis', 'openai', '@anthropic-ai/sdk', 'langchain',
  // validation, parsing, formats
  'zod', 'yup', 'joi', 'ajv', 'validator', 'class-validator', 'qs', 'query-string', 'cookie',
  'mime', 'mime-types', 'form-data', 'busboy', 'formidable', 'yaml', 'js-yaml', 'json5', 'ini',
  'toml', 'xml2js', 'cheerio', 'jsdom', 'marked', 'markdown-it', 'highlight.js', 'prismjs',
  'handlebars', 'ejs', 'pug', 'mustache', 'csv-parse', 'papaparse', 'xlsx', 'exceljs',
  'pdfkit', 'pdf-lib', 'jspdf', 'qrcode', 'uuid', 'nanoid', 'semver', 'path-to-regexp',
  // dates, numbers, utilities
  'moment', 'dayjs', 'date-fns', 'luxon', 'lodash', 'lodash-es', 'lodash.merge', 'lodash.get',
  'lodash.debounce', 'lodash.clonedeep', 'underscore', 'ramda', 'immutable', 'deepmerge',
  'object-assign', 'bignumber.js', 'decimal.js', 'big.js', 'numeral', 'crypto-js',
  'node-forge', 'ethers', 'web3', 'i18next', 'async', 'bluebird', 'p-limit', 'p-queue',
  'eventemitter3', 'debug', 'ms', 'is-number', 'kind-of', 'escape-string-regexp',
  // cli and terminal
  'commander', 'yargs', 'minimist', 'inquirer', 'prompts', 'enquirer', 'ora', 'chalk',
  'kleur', 'picocolors', 'colors', 'ansi-styles', 'strip-ansi', 'string-width', 'wrap-ansi',
  'supports-color', 'boxen', 'figlet', 'cli-table3', 'cli-progress', 'progress', 'listr2',
  'execa', 'cross-spawn', 'shelljs', 'which', 'open', 'dotenv', 'dotenv-expand', 'cross-env',
  'config', 'rc', 'winston', 'pino', 'bunyan', 'log4js',
  // files and streams
  'fs-extra', 'graceful-fs', 'jsonfile', 'rimraf', 'mkdirp', 'glob', 'fast-glob', 'globby',
  'minimatch', 'micromatch', 'picomatch', 'braces', 'fill-range', 'ignore', 'chokidar',
  'resolve', 'archiver', 'adm-zip', 'tar', 'jszip', 'pako', 'readable-stream', 'through2',
  'safe-buffer', 'buffer', 'events', 'util', 'process', 'sharp', 'jimp', 'canvas',
  // build tools and runtimes
  'typescript', 'ts-node', 'tsx', 'tslib', 'esbuild', 'webpack', 'webpack-cli',
  'webpack-dev-server', 'rollup', 'vite', 'parcel', 'terser', 'uglify-js', '@babel/core',
  '@babel/preset-env', '@babel/preset-react', 'babel-loader', 'ts-loader', 'css-loader',
  'style-loader', 'file-loader', 'url-loader', 'html-webpack-plugin',
  'mini-css-extract-plugin', 'core-js', 'regenerator-runtime', 'source-map',
  'source-map-support', 'nodemon', 'pm2', 'concurrently', 'nx', 'lerna', 'turbo', 'npm',
  'yarn', 'pnpm', 'node-gyp', 'nan', 'bindings', 'node-addon-api', 'prebuild-install',
  // quality and testing
  'eslint', 'prettier', 'stylelint', 'husky', 'lint-staged', 'eslint-config-prettier',
  'eslint-plugin-react', 'eslint-plugin-import', 'eslint-config-airbnb',
  '@typescript-eslint/parser', '@typescript-eslint/eslint-plugin', 'jest', 'mocha', 'chai',
  'sinon', 'vitest', 'cypress', 'playwright', '@playwright/test', 'puppeteer',
  'puppeteer-core', 'selenium-webdriver', 'supertest', 'nock', 'msw', '@faker-js/faker',
  'storybook', '@storybook/react',
  // types
  '@types/node', '@types/react', '@types/react-dom', '@types/express', '@types/jest',
  '@types/lodash',
]);
