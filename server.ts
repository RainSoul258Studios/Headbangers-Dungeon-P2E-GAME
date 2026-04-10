import express from 'express';
import { createServer as createViteServer } from 'vite';
import { Sequelize, DataTypes } from 'sequelize';
import cors from 'cors';
import path from 'path';

// --- Filter for standardized logging ---
function logFilter(action: string, data: any): string {
  const timestamp = new Date().toISOString();
  const dataString = typeof data === 'object' ? JSON.stringify(data) : String(data);
  return `[${timestamp}] ACTION: ${action.toUpperCase()} | DATA: ${dataString}`;
}

// --- SQL Database Setup (Accounting & Auditing & Game State) ---
const sequelize = new Sequelize({
  dialect: 'sqlite',
  storage: './database.sqlite',
  logging: false
});

const TransactionLog = sequelize.define('TransactionLog', {
  address: { type: DataTypes.STRING, allowNull: false },
  type: { type: DataTypes.STRING, allowNull: false }, // 'DEPOSIT', 'WITHDRAW', 'GAME_EVENT'
  amount: { type: DataTypes.FLOAT, allowNull: true },
  txHash: { type: DataTypes.STRING, allowNull: true },
  network: { type: DataTypes.STRING, allowNull: true },
  details: { type: DataTypes.TEXT, allowNull: true },
  standardizedLog: { type: DataTypes.TEXT, allowNull: false }
});

const GameState = sequelize.define('GameState', {
  address: { type: DataTypes.STRING, allowNull: false, unique: true },
  usdtBalance: { type: DataTypes.FLOAT, defaultValue: 0 },
  gameState: { type: DataTypes.JSON, defaultValue: {} },
  lastUpdated: { type: DataTypes.DATE, defaultValue: DataTypes.NOW }
});

async function startServer() {
  const app = express();
  const PORT = 3000;

  app.use(cors());
  app.use(express.json());

  // Connect to Databases
  try {
    await sequelize.sync();
    console.log('SQL Database synced for accounting, auditing, and game state.');
  } catch (error) {
    console.error('Database setup error:', error);
  }

  // --- API Routes ---

  app.get('/api/config', (req, res) => {
    res.json({ gameWallet: process.env.GAME_WALLET_ADDRESS || '0x0000000000000000000000000000000000000000' });
  });

  app.get('/api/balance/:address', async (req, res) => {
    try {
      const { address } = req.params;
      let [state] = await GameState.findOrCreate({
        where: { address },
        defaults: { usdtBalance: 0, gameState: {} }
      });
      res.json({ success: true, balance: state.getDataValue('usdtBalance'), gameState: state.getDataValue('gameState') });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  app.post('/api/deposit', async (req, res) => {
    try {
      const { address, amount, txHash, network, chainId } = req.body;
      
      let [state] = await GameState.findOrCreate({
        where: { address },
        defaults: { usdtBalance: 0, gameState: {} }
      });
      
      state.set('usdtBalance', state.getDataValue('usdtBalance') + amount);
      await state.save();

      // Log to SQL with standardized filter
      const logStr = logFilter('deposit', req.body);
      await TransactionLog.create({
        address, type: 'DEPOSIT', amount, txHash, network, details: JSON.stringify({ chainId }), standardizedLog: logStr
      });

      res.json({ success: true, balance: state.getDataValue('usdtBalance') });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  app.post('/api/withdraw', async (req, res) => {
    try {
      const { address, targetAddress, amount, network } = req.body;
      const fee = amount * 0.02;
      const totalDeduction = amount + fee;
      const finalTarget = targetAddress || address;

      const state = await GameState.findOne({ where: { address } });
      if (!state || state.getDataValue('usdtBalance') < totalDeduction) {
        return res.status(400).json({ success: false, error: 'Insufficient funds' });
      }
      
      state.set('usdtBalance', state.getDataValue('usdtBalance') - totalDeduction);
      await state.save();

      // Mock txHash for withdrawal
      const txHash = '0x' + Math.random().toString(16).slice(2) + Math.random().toString(16).slice(2);

      // Log to SQL with standardized filter
      const logStr = logFilter('withdraw', req.body);
      await TransactionLog.create({
        address, type: 'WITHDRAW', amount, txHash, network, details: JSON.stringify({ fee, targetAddress: finalTarget }), standardizedLog: logStr
      });

      res.json({ success: true, txHash, balance: state.getDataValue('usdtBalance'), targetAddress: finalTarget });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  app.post('/api/save-game', async (req, res) => {
    try {
      const { address, gameState } = req.body;
      
      // Basic validation to prevent obvious cheating
      if (gameState.hp > 9999 || gameState.attack > 9999) {
         return res.status(400).json({ success: false, error: 'Invalid game state parameters detected.' });
      }

      let [state] = await GameState.findOrCreate({
        where: { address },
        defaults: { usdtBalance: 0, gameState: {} }
      });
      
      state.set('gameState', gameState);
      state.set('lastUpdated', new Date());
      await state.save();

      // Log to SQL with standardized filter
      const logStr = logFilter('save_game', { address, floor: gameState.floor, hp: gameState.hp });
      await TransactionLog.create({
        address, type: 'GAME_EVENT', standardizedLog: logStr
      });

      res.json({ success: true });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  app.get('/api/leaderboard', async (req, res) => {
    try {
      const topPlayers = await GameState.findAll({
        attributes: ['address', 'usdtBalance', 'gameState'],
        order: [['usdtBalance', 'DESC']],
        limit: 10
      });
      
      // Map to match previous format if needed
      const leaderboard = topPlayers.map(p => ({
        address: p.getDataValue('address'),
        usdtBalance: p.getDataValue('usdtBalance'),
        gameState: { floor: (p.getDataValue('gameState') as any)?.floor || 1 }
      }));
      
      res.json({ success: true, leaderboard });
    } catch (error: any) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  // Vite middleware for development
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();
