const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const DATA_DIR = path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'chainlens-data.json');
const HASH_ITERATIONS = 20000;

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.pbkdf2Sync(password, salt, HASH_ITERATIONS, 64, 'sha512').toString('hex');
  return `pbkdf2$${HASH_ITERATIONS}$${salt}$${hash}`;
}

function comparePassword(password, storedHash) {
  if (!storedHash || !storedHash.startsWith('pbkdf2$')) {
    return false;
  }

  const [prefix, iterations, salt, hash] = storedHash.split('$');
  if (!prefix || !iterations || !salt || !hash) {
    return false;
  }

  const derivedHash = crypto.pbkdf2Sync(password, salt, Number(iterations), 64, 'sha512').toString('hex');
  return crypto.timingSafeEqual(Buffer.from(hash), Buffer.from(derivedHash));
}

function ensureDataFile() {
  if (!fs.existsSync(DATA_FILE)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const initialData = {
      admins: [],
      users: [],
      userLoginActivity: [],
      adminLoginHistory: []
    };
    fs.writeFileSync(DATA_FILE, JSON.stringify(initialData, null, 2));
  }
}

function readData() {
  ensureDataFile();
  return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
}

function writeData(data) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(DATA_FILE, JSON.stringify(data, null, 2));
}

async function loadStore() {
  const data = readData();

  if (!data.admins || data.admins.length === 0) {
    const firstHash = hashPassword('admin123');
    const secondHash = hashPassword('admin123');

    data.admins = [
      {
        id: 1,
        admin_name: 'ChainLens Admin',
        email: 'admin@gmail.com',
        password_hash: firstHash,
        role: 'admin',
        created_at: new Date().toISOString()
      },
      {
        id: 2,
        admin_name: 'System Admin',
        email: 'admin@chainlens.com',
        password_hash: secondHash,
        role: 'admin',
        created_at: new Date().toISOString()
      }
    ];

    data.adminLoginHistory = [
      {
        id: 1,
        admin_name: 'ChainLens Admin',
        admin_email: 'admin@gmail.com',
        login_time: new Date().toISOString(),
        ip_address: '127.0.0.1',
        status: 'SUCCESS'
      }
    ];

    data.users = [
      {
        id: 101,
        full_name: 'Demo User',
        email: 'demo@chainlens.com',
        password_hash: hashPassword('demo123'),
        role: 'user',
        created_at: new Date().toISOString(),
        last_login: new Date().toISOString(),
        status: 'ONLINE'
      }
    ];

    data.userLoginActivity = [
      {
        id: 201,
        user_name: 'Demo User',
        email: 'demo@chainlens.com',
        status: 'SUCCESS',
        login_time: new Date().toISOString(),
        ip_address: '127.0.0.1'
      }
    ];

    writeData(data);
  }

  return data;
}

async function authenticateAdmin(email, password) {
  const data = await loadStore();
  const admin = data.admins.find((entry) => entry.email.toLowerCase() === email.toLowerCase());

  if (!admin) {
    return { success: false };
  }

  const passwordMatch = comparePassword(password, admin.password_hash);
  return { success: passwordMatch, admin };
}

async function addAdminLoginRecord(admin, ipAddress, status) {
  const data = await loadStore();
  const record = {
    id: Date.now(),
    admin_id: admin.id,
    admin_name: admin.admin_name,
    admin_email: admin.email,
    login_time: new Date().toISOString(),
    ip_address: ipAddress || '127.0.0.1',
    status
  };

  data.adminLoginHistory.push(record);
  if (data.adminLoginHistory.length > 20) {
    data.adminLoginHistory = data.adminLoginHistory.slice(-20);
  }

  writeData(data);
  return data.adminLoginHistory.slice().reverse();
}

async function authenticateUser(email, password) {
  const data = await loadStore();
  const user = data.users.find((entry) => entry.email.toLowerCase() === email.toLowerCase());

  if (!user) {
    return { success: false };
  }

  const passwordMatch = comparePassword(password, user.password_hash);
  return { success: passwordMatch, user };
}

async function addUser({ fullName, email, password }) {
  const data = await loadStore();
  const normalizedEmail = email.toLowerCase();
  const existingUser = data.users.find((entry) => entry.email.toLowerCase() === normalizedEmail);

  if (existingUser) {
    return { success: false, message: 'An account with that email already exists.' };
  }

  const passwordHash = hashPassword(password);
  const user = {
    id: Date.now(),
    full_name: fullName,
    email: normalizedEmail,
    password_hash: passwordHash,
    role: 'user',
    created_at: new Date().toISOString(),
    last_login: null,
    status: 'OFFLINE'
  };

  data.users.push(user);
  writeData(data);
  return { success: true, user };
}

async function recordUserLogin(email, { fullName, ipAddress, status = 'SUCCESS' }) {
  const data = await loadStore();
  const normalizedEmail = email.toLowerCase();
  let user = data.users.find((entry) => entry.email.toLowerCase() === normalizedEmail);

  if (!user) {
    user = {
      id: Date.now(),
      full_name: fullName || normalizedEmail,
      email: normalizedEmail,
      password_hash: hashPassword('temporary-password'),
      role: 'user',
      created_at: new Date().toISOString(),
      last_login: null,
      status: 'OFFLINE'
    };
    data.users.push(user);
  }

  if (status === 'SUCCESS') {
    user.last_login = new Date().toISOString();
    user.status = 'ONLINE';
  }

  const activityEntry = {
    id: Date.now(),
    user_name: user.full_name || fullName || normalizedEmail,
    email: user.email,
    status,
    login_time: new Date().toISOString(),
    ip_address: ipAddress || '127.0.0.1'
  };

  data.userLoginActivity.push(activityEntry);
  if (data.userLoginActivity.length > 50) {
    data.userLoginActivity = data.userLoginActivity.slice(-50);
  }

  writeData(data);
  return {
    user,
    activity: data.userLoginActivity.slice().reverse().slice(0, 10)
  };
}

async function getDashboardData() {
  const data = await loadStore();
  const userActivity = (data.userLoginActivity || [])
    .slice()
    .reverse()
    .slice(0, 10);
  const activeSessions = (data.users || []).filter((user) => {
    if (!user.last_login) return false;
    const diff = Date.now() - new Date(user.last_login).getTime();
    return diff < 5 * 60 * 1000;
  }).length;

  return {
    users: data.users || [],
    history: data.adminLoginHistory || [],
    userActivity,
    activeSessions
  };
}

module.exports = {
  loadStore,
  authenticateAdmin,
  addAdminLoginRecord,
  authenticateUser,
  addUser,
  recordUserLogin,
  getDashboardData
};
