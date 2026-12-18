import { Router } from 'express';
import {
    getAllJobs,
    getJobById,
    cancelJob,
    getPrinterStatus,
    setPrinterLight,
    connectPrinter,
    getMetrics,
    getJobProgress,
    retryJob,
    deleteJob,
    confirmPrinterReady
} from '../controllers/printerController.js';
import requireAuth from '../middleware/requireAuth.js';
import requireAdmin from '../middleware/requireAdmin.js';
import { DEFAULT_DEVICE_ID, recordViewerActivity } from '../services/printerStatusCache.js';


export const printerRouter = Router()

printerRouter.use((req, _res, next) => {
    const deviceId =
        (typeof req.query.deviceId === 'string' && req.query.deviceId) ||
        (req.body && typeof req.body === 'object' && typeof req.body.deviceId === 'string' && req.body.deviceId) ||
        DEFAULT_DEVICE_ID;
    recordViewerActivity(deviceId);
    next();
});


printerRouter.get('/jobs', getAllJobs);
printerRouter.get('/jobs/:jobId', requireAuth ,getJobById);
printerRouter.get('/jobs/:jobId/progress', getJobProgress);
printerRouter.post('/jobs/:jobId/cancel', requireAuth, cancelJob);
printerRouter.post('/jobs/:jobId/retry', requireAuth, retryJob);
printerRouter.post('/jobs/:jobId/confirm-ready', requireAuth, confirmPrinterReady);
printerRouter.delete('/jobs/:jobId', requireAuth ,requireAdmin ,deleteJob);

printerRouter.get('/status', getPrinterStatus);
printerRouter.post('/light', requireAuth, setPrinterLight);
printerRouter.post('/connect', requireAuth, connectPrinter);

printerRouter.get('/metrics', getMetrics);
