const express = require('express');
const {
  authenticateAdmin,
  addAdminLoginRecord,
  getDashboardData
} = require('../sharedStore');

const app = express();
const port = process.env.PORT || 4000;

app.use(express.json());
app.use(express.static(__dirname));

app.post('/api/admin/login', async (req, res) => {
  try {
    const { name, email, password } = req.body;
    if (!email || !password) {
      return res.status(400).json({ success: false, message: 'Email and password are required.' });
    }

    const result = await authenticateAdmin(email, password);
    if (!result.success) {
      await addAdminLoginRecord({ id: 0, admin_name: name || email, email }, req.ip, 'FAILED');
      return res.status(401).json({ success: false, message: 'Invalid credentials.' });
    }

    const history = await addAdminLoginRecord(result.admin, req.ip, 'SUCCESS');
    const dashboardData = await getDashboardData();

    res.json({
      success: true,
      adminName: name || result.admin.admin_name,
      history,
      users: dashboardData.users,
      activeSessions: dashboardData.activeSessions,
      userActivity: dashboardData.userActivity
    });
  } catch (error) {
    console.error('Admin login error:', error);
    res.status(500).json({ success: false, message: 'Server error.' });
  }
});

app.get('/api/admin/history', async (req, res) => {
  try {
    const data = await getDashboardData();
    res.json({ success: true, history: data.history });
  } catch (error) {
    console.error('History fetch error:', error);
    res.status(500).json({ success: false, message: 'Server error.' });
  }
});

app.listen(port, () => {
  console.log(`Admin backend running at http://localhost:${port}`);
});
