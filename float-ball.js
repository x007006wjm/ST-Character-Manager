import { doc, parentWin } from './context.js';
import { ICONS } from './constants.js';

const BALL_ID = 'cmFloatBall';
const POSITION_KEY = 'cm_floatBall_position';
const BALL_SIZE = 46;
const MARGIN = 10;

let cleanupListeners = null;

/**
 * 将悬浮球坐标约束在当前视口安全范围内
 * @param {number} left
 * @param {number} top
 * @returns {{ left: number, top: number }}
 */
function clampPosition(left, top) {
    const win = parentWin || window;
    const maxLeft = Math.max(MARGIN, win.innerWidth - BALL_SIZE - MARGIN);
    const maxTop = Math.max(MARGIN, win.innerHeight - BALL_SIZE - MARGIN);
    return {
        left: Math.min(Math.max(MARGIN, left), maxLeft),
        top: Math.min(Math.max(MARGIN, top), maxTop)
    };
}

/**
 * 加载保存的位置
 * @returns {{ left: number, top: number }}
 */
function loadPosition() {
    try {
        const saved = localStorage.getItem(POSITION_KEY);
        if (saved) {
            const pos = JSON.parse(saved);
            if (typeof pos.left === 'number' && typeof pos.top === 'number') {
                return clampPosition(pos.left, pos.top);
            }
        }
    } catch (e) {}
    const win = parentWin || window;
    return clampPosition(win.innerWidth - BALL_SIZE - MARGIN, win.innerHeight / 2 - BALL_SIZE / 2);
}

/**
 * 保存位置
 * @param {number} left
 * @param {number} top
 */
function savePosition(left, top) {
    try {
        localStorage.setItem(POSITION_KEY, JSON.stringify({ left, top }));
    } catch (e) {}
}

/**
 * 创建悬浮球（原生 Pointer + Touch/Mouse 拖拽，完美兼容安卓触屏与桌面端）
 * @param {Function} openModalCallback - 打开弹窗的回调
 * @returns {HTMLDivElement|null}
 */
export function createFloatBall(openModalCallback) {
    if (doc.getElementById(BALL_ID)) return null;

    const ball = doc.createElement('div');
    ball.id = BALL_ID;
    ball.className = 'cm-float-ball';
    ball.innerHTML = ICONS.folder;
    ball.title = '角色卡管理';
    ball.setAttribute('role', 'button');
    ball.setAttribute('aria-label', '打开角色卡管理');

    let currentPos = loadPosition();
    ball.style.left = currentPos.left + 'px';
    ball.style.top = currentPos.top + 'px';

    doc.body.appendChild(ball);

    const win = parentWin || window;
    const DRAG_THRESHOLD = 6;
    let isPointerDown = false;
    let hasDragged = false;
    let activePointerId = null;
    let startClientX = 0;
    let startClientY = 0;
    let startLeft = currentPos.left;
    let startTop = currentPos.top;

    const applyPos = (left, top) => {
        currentPos = clampPosition(left, top);
        ball.style.left = currentPos.left + 'px';
        ball.style.top = currentPos.top + 'px';
    };

    const onStart = (clientX, clientY, pointerId = null) => {
        isPointerDown = true;
        hasDragged = false;
        activePointerId = pointerId;
        startClientX = clientX;
        startClientY = clientY;
        startLeft = currentPos.left;
        startTop = currentPos.top;
    };

    const onMove = (clientX, clientY) => {
        if (!isPointerDown) return;
        const dx = clientX - startClientX;
        const dy = clientY - startClientY;
        if (!hasDragged && Math.hypot(dx, dy) > DRAG_THRESHOLD) {
            hasDragged = true;
            ball.classList.add('is-dragging');
        }
        if (hasDragged) {
            applyPos(startLeft + dx, startTop + dy);
        }
    };

    const onEnd = () => {
        if (!isPointerDown) return;
        isPointerDown = false;
        activePointerId = null;
        ball.classList.remove('is-dragging');
        if (hasDragged) {
            savePosition(currentPos.left, currentPos.top);
            setTimeout(() => { hasDragged = false; }, 120);
        }
    };

    const handleResize = () => applyPos(currentPos.left, currentPos.top);

    if (typeof win.PointerEvent !== 'undefined') {
        const onPointerDown = (e) => {
            if (e.button !== undefined && e.button !== 0 && e.pointerType === 'mouse') return;
            onStart(e.clientX, e.clientY, e.pointerId);
            try { ball.setPointerCapture(e.pointerId); } catch (_) {}
        };
        const onPointerMove = (e) => {
            if (!isPointerDown || (activePointerId !== null && e.pointerId !== activePointerId)) return;
            onMove(e.clientX, e.clientY);
        };
        const onPointerUp = (e) => {
            if (activePointerId !== null && e.pointerId !== activePointerId) return;
            try { ball.releasePointerCapture(e.pointerId); } catch (_) {}
            onEnd();
        };

        ball.addEventListener('pointerdown', onPointerDown);
        ball.addEventListener('pointermove', onPointerMove);
        ball.addEventListener('pointerup', onPointerUp);
        ball.addEventListener('pointercancel', onPointerUp);
        win.addEventListener('resize', handleResize);

        cleanupListeners = () => {
            ball.removeEventListener('pointerdown', onPointerDown);
            ball.removeEventListener('pointermove', onPointerMove);
            ball.removeEventListener('pointerup', onPointerUp);
            ball.removeEventListener('pointercancel', onPointerUp);
            win.removeEventListener('resize', handleResize);
        };
    } else {
        // 兼容老旧安卓 WebView（无 PointerEvent）
        const onTouchStart = (e) => {
            if (!e.touches || !e.touches[0]) return;
            onStart(e.touches[0].clientX, e.touches[0].clientY);
        };
        const onTouchMove = (e) => {
            if (!isPointerDown || !e.touches || !e.touches[0]) return;
            e.preventDefault();
            onMove(e.touches[0].clientX, e.touches[0].clientY);
        };
        const onMouseDown = (e) => {
            if (e.button !== 0) return;
            onStart(e.clientX, e.clientY);
        };
        const onMouseMove = (e) => onMove(e.clientX, e.clientY);

        ball.addEventListener('touchstart', onTouchStart, { passive: true });
        doc.addEventListener('touchmove', onTouchMove, { passive: false });
        doc.addEventListener('touchend', onEnd);
        ball.addEventListener('mousedown', onMouseDown);
        doc.addEventListener('mousemove', onMouseMove);
        doc.addEventListener('mouseup', onEnd);
        win.addEventListener('resize', handleResize);

        cleanupListeners = () => {
            ball.removeEventListener('touchstart', onTouchStart);
            doc.removeEventListener('touchmove', onTouchMove);
            doc.removeEventListener('touchend', onEnd);
            ball.removeEventListener('mousedown', onMouseDown);
            doc.removeEventListener('mousemove', onMouseMove);
            doc.removeEventListener('mouseup', onEnd);
            win.removeEventListener('resize', handleResize);
        };
    }

    ball.addEventListener('click', () => {
        if (!hasDragged) {
            openModalCallback();
        }
    });

    return ball;
}

/**
 * 移除悬浮球
 */
export function removeFloatBall() {
    if (cleanupListeners) {
        cleanupListeners();
        cleanupListeners = null;
    }
    const ball = doc.getElementById(BALL_ID);
    if (ball) {
        ball.remove();
    }
}
