// Names people (and AI tools) try to install because that is what they import: "pip install
// cv2" for opencv-python, "pip install sqlite3" for a module that comes with Python. On PyPI
// such a name is missing, an empty placeholder, or somebody else's library that happens to
// have it, so installing it gets the wrong thing (or something planted there).

import { normalizePypiName } from './adapters/pypi.js';

/**
 * Import name (as written in code) -> the PyPI project that provides it. Only names whose
 * PyPI project is missing or a different one; a name that is itself a well-used project of
 * its own (multipart, memcache, snappy, Levenshtein, pdfminer) is left out. A placeholder that
 * just depends on the right project (bs4, dotenv, discord) passes the check.
 */
const IMPORT_TO_PACKAGE: Record<string, string> = {
  cv2: 'opencv-python',
  PIL: 'pillow',
  yaml: 'pyyaml',
  ruamel: 'ruamel.yaml',
  sklearn: 'scikit-learn',
  skimage: 'scikit-image',
  umap: 'umap-learn',
  faiss: 'faiss-cpu',
  Bio: 'biopython',
  bs4: 'beautifulsoup4',
  dotenv: 'python-dotenv',
  jwt: 'pyjwt',
  jose: 'python-jose',
  attr: 'attrs',
  dateutil: 'python-dateutil',
  slugify: 'python-slugify',
  magic: 'python-magic',
  jinja: 'jinja2',
  Crypto: 'pycryptodome',
  Cryptodome: 'pycryptodomex',
  OpenSSL: 'pyopenssl',
  nacl: 'pynacl',
  dns: 'dnspython',
  socks: 'pysocks',
  websocket: 'websocket-client',
  zmq: 'pyzmq',
  kafka: 'kafka-python',
  ldap: 'python-ldap',
  git: 'gitpython',
  MySQLdb: 'mysqlclient',
  mysql: 'mysql-connector-python',
  rest_framework: 'djangorestframework',
  pkg_resources: 'setuptools',
  distutils: 'setuptools',
  googleapiclient: 'google-api-python-client',
  apiclient: 'google-api-python-client',
  telegram: 'python-telegram-bot',
  telebot: 'pytelegrambotapi',
  discord: 'discord.py',
  docx: 'python-docx',
  pptx: 'python-pptx',
  fitz: 'pymupdf',
  serial: 'pyserial',
  usb: 'pyusb',
  bluetooth: 'pybluez',
  RPi: 'rpi-gpio',
  speech_recognition: 'speechrecognition',
  cairo: 'pycairo',
  gi: 'pygobject',
  OpenGL: 'pyopengl',
  wx: 'wxpython',
  Xlib: 'python-xlib',
  win32api: 'pywin32',
  win32con: 'pywin32',
  win32gui: 'pywin32',
  win32com: 'pywin32',
  pythoncom: 'pywin32',
};

/** Python's standard library (3.12), without the modules removed in 3.13 and internal ones. */
const STDLIB = (
  'abc argparse array ast asyncio atexit base64 bdb binascii bisect builtins bz2 cProfile calendar cmath cmd code ' +
  'codecs codeop collections colorsys compileall concurrent configparser contextlib contextvars copy copyreg csv ' +
  'ctypes curses dataclasses datetime dbm decimal difflib dis doctest email encodings ensurepip enum errno ' +
  'faulthandler fcntl filecmp fileinput fnmatch fractions ftplib functools gc getopt getpass gettext glob graphlib ' +
  'grp gzip hashlib heapq hmac html http imaplib importlib inspect io ipaddress itertools json keyword linecache ' +
  'locale logging lzma mailbox marshal math mimetypes mmap modulefinder msvcrt multiprocessing netrc numbers ' +
  'operator optparse os pathlib pdb pickle pickletools pkgutil platform plistlib poplib pprint profile pstats pty ' +
  'pwd py_compile pyclbr pydoc pyexpat queue quopri random re readline reprlib resource rlcompleter runpy sched ' +
  'secrets select selectors shelve shlex shutil signal site smtplib socket socketserver sqlite3 ssl stat ' +
  'statistics string stringprep struct subprocess symtable sys sysconfig syslog tabnanny tarfile tempfile termios ' +
  'textwrap threading time timeit tkinter token tokenize tomllib trace traceback tracemalloc tty turtle types ' +
  'typing unicodedata unittest urllib uuid venv warnings wave weakref webbrowser winreg winsound wsgiref xml ' +
  'xmlrpc zipapp zipfile zipimport zlib zoneinfo'
).split(' ');

/** Where a standard module is missing from some Python installs. */
const STDLIB_NOTES: Record<string, string> = {
  tkinter: 'If Python was installed without it, add it with the system package manager (python3-tk on Debian and Ubuntu).',
  curses: 'On Windows, the package that provides it is windows-curses.',
  readline: 'On Windows, the package that provides it is pyreadline3.',
};

export type ImportNameHint =
  | { kind: 'package'; importName: string; target: string }
  | { kind: 'stdlib'; importName: string; note?: string };

const HINTS = new Map<string, ImportNameHint>();
for (const [importName, target] of Object.entries(IMPORT_TO_PACKAGE)) {
  HINTS.set(normalizePypiName(importName), { kind: 'package', importName, target });
}
for (const importName of STDLIB) {
  HINTS.set(normalizePypiName(importName), { kind: 'stdlib', importName, note: STDLIB_NOTES[importName] });
}

/** What a PyPI name is, if it is one people install by its import name. */
export function importNameHint(name: string): ImportNameHint | undefined {
  return HINTS.get(normalizePypiName(name));
}

/** " Did you mean "opencv-python"? You import cv2 from it." / " sqlite3 comes with Python...". */
export function importHintText(hint: ImportNameHint): string {
  if (hint.kind === 'package') return ` Did you mean "${hint.target}"? You import ${hint.importName} from it.`;
  return (
    ` ${hint.importName} comes with Python (it is in the standard library), so there is nothing to install.` +
    (hint.note ? ` ${hint.note}` : '')
  );
}
