const express = require('express');
const {
  authenticateUser,
  addUser,
  recordUserLogin,
  loadStore
} = require('../sharedStore');

const app = express();
const port = process.env.PORT || 3000;

app.use(express.json());
app.use(express.static(__dirname));

app.post('/api/login', async (req, res) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) {
      return res.status(400).json({ success: false, message: 'Email and password are required.' });
    }

    const result = await authenticateUser(email, password);
    if (!result.success) {
      await recordUserLogin(email, { fullName: '', ipAddress: req.ip, status: 'FAILED' });
      return res.status(401).json({ success: false, message: 'Invalid credentials.' });
    }

    const activity = await recordUserLogin(email, { fullName: result.user.full_name, ipAddress: req.ip, status: 'SUCCESS' });
    res.json({ success: true, fullName: result.user.full_name, activity: activity.activity });
  } catch (error) {
    console.error('Login error:', error);
    res.status(500).json({ success: false, message: 'Server error.' });
  }
});

app.post('/api/signup', async (req, res) => {
  try {
    const { fullName, email, password } = req.body;
    if (!fullName || !email || !password) {
      return res.status(400).json({ success: false, message: 'Full name, email, and password are required.' });
    }

    const result = await addUser({ fullName, email, password });
    if (!result.success) {
      return res.status(409).json(result);
    }

    res.json({ success: true });
  } catch (error) {
    console.error('Signup error:', error);
    res.status(500).json({ success: false, message: 'Server error.' });
  }
});

app.get('/api/user-activity', async (req, res) => {
  try {
    const data = await loadStore();
    res.json({ success: true, activity: (data.userLoginActivity || []).slice().reverse().slice(0, 10) });
  } catch (error) {
    console.error('User activity fetch error:', error);
    res.status(500).json({ success: false, message: 'Server error.' });
  }
});

app.listen(port, () => {
  console.log(`Login backend running at http://localhost:${port}`);
});
