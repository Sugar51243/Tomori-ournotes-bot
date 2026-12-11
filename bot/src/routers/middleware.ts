import { Request, Response, NextFunction } from 'express';
import { validationResult } from 'express-validator';
import { logger } from '../logger';

/**
 * 中间件: 统一处理请求日志与参数验证
 */

export const middleware = (req: Request, res: Response, next: NextFunction) => {
    const requestTime = Date.now();
    // 只记录方法与路径：body 里可能有绑定码、玩家 ID、关键词等敏感输入，不能进 info 日志
    logger('Request', `${req.ip} ${req.method} ${req.baseUrl}${req.path}`);

    const errors = validationResult(req);
    if (!errors.isEmpty()) {
        logger(
            'Validation Failed',
            `${req.ip} ${req.method} ${req.baseUrl}${req.path} ${errors.array().map(e => ('path' in e ? e.path : e.type)).join(',')}`
        );
        return res.status(400).send({ status: 'failed', data: `参数错误`, error: errors.array() });
    }

    const originalSend = res.send;
    let isLogged = false;
    res.send = function (body?: unknown) {
        if (!isLogged) {
            isLogged = true;
            const duration = Date.now() - requestTime;
            const size = Buffer.byteLength(JSON.stringify(body)) / 1024 / 1024;
            logger('Response', `${req.ip} ${req.baseUrl}${req.path} ${size.toFixed(2)}MB ${duration}ms`);
        }
        return originalSend.call(this, body);
    };

    next();
};
