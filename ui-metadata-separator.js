import { doc } from './context.js';
import { createBaseDialog } from './ui-utils.js';
import { notify } from './utils.js';
import { extractCharDataFromPNG } from './utils/png-metadata.js';
import { ICONS } from './constants.js';

export function openMetadataSeparatorDialog() {
    let currentFile = null;
    let currentJsonData = null;

    let html = `
    <div class="cm-metadata-separator">
        <style>
            .cm-metadata-separator { padding: 4px; display: flex; flex-direction: column; gap: 14px; }
            .cm-ms-upload-area {
                border: 1.5px dashed var(--cm-border-strong);
                border-radius: var(--cm-radius-lg, 14px);
                padding: 36px 20px;
                text-align: center;
                cursor: pointer;
                transition: background-color 0.2s, border-color 0.2s;
                background-color: var(--cm-bg);
                color: var(--cm-text);
            }
            .cm-ms-upload-area:hover, .cm-ms-upload-area.drag-over {
                background-color: var(--cm-primary-soft);
                border-color: var(--cm-primary);
            }
            .cm-ms-upload-icon { display: flex; justify-content: center; margin-bottom: 10px; color: var(--cm-accent); }
            .cm-ms-upload-icon svg { width: 32px; height: 32px; }
            .cm-ms-upload-text { font-size: 13.5px; color: var(--cm-text-sec); }
            
            .cm-ms-result-area { display: none; flex-direction: column; gap: 12px; }
            .cm-ms-preview {
                display: flex;
                align-items: flex-start;
                gap: 14px;
                background: var(--cm-bg-ter);
                border: 1px solid var(--cm-border);
                padding: 12px;
                border-radius: var(--cm-radius, 10px);
            }
            .cm-ms-preview img {
                max-height: 120px;
                max-width: 120px;
                object-fit: contain;
                border-radius: var(--cm-radius-sm, 6px);
                background: var(--cm-bg);
                border: 1px solid var(--cm-border);
            }
            .cm-ms-file-info {
                flex: 1;
                display: flex;
                flex-direction: column;
                gap: 8px;
                overflow: hidden;
            }
            .cm-ms-filename { font-weight: 600; font-size: 13.5px; color: var(--cm-text); word-break: break-all; }
            .cm-ms-actions { display: flex; gap: 8px; flex-wrap: wrap; margin-top: auto; }
            
            .cm-ms-json-container {
                position: relative;
                background: var(--cm-bg);
                border-radius: var(--cm-radius, 10px);
                border: 1px solid var(--cm-border);
                display: flex;
                flex-direction: column;
                overflow: hidden;
            }
            .cm-ms-json-header {
                padding: 9px 14px;
                background: var(--cm-bg-ter);
                border-bottom: 1px solid var(--cm-border);
                display: flex;
                justify-content: space-between;
                align-items: center;
                font-size: 12px;
                font-weight: 600;
                color: var(--cm-text-sec);
            }
            .cm-ms-json-body {
                margin: 0;
                padding: 12px 14px;
                max-height: 300px;
                overflow-y: auto;
                font-family: var(--cm-font-mono, monospace);
                font-size: 12px;
                line-height: 1.55;
                color: var(--cm-text);
                white-space: pre-wrap;
                word-break: break-all;
            }
        </style>
        
        <div class="cm-ms-upload-area" id="cmMsUploadArea">
            <div class="cm-ms-upload-icon">${ICONS.upload}</div>
            <div class="cm-ms-upload-text">点击或将 PNG 角色卡拖拽到此处解析</div>
            <input type="file" id="cmMsFileInput" accept="image/png" style="display:none">
        </div>

        <div class="cm-ms-result-area" id="cmMsResultArea">
            <div class="cm-ms-preview">
                <img id="cmMsImagePreview" src="" alt="preview" />
                <div class="cm-ms-file-info">
                    <div class="cm-ms-filename" id="cmMsFileName">filename.png</div>
                    <div class="cm-ms-actions">
                        <div class="cm-btn cm-btn-primary" id="cmMsBtnSaveJson">
                            ${ICONS.download} 保存 JSON
                        </div>
                        <div class="cm-btn cm-btn-primary" id="cmMsBtnSavePng">
                            ${ICONS.image} 保存原图
                        </div>
                        <div class="cm-btn cm-btn-secondary" id="cmMsBtnClear">清空</div>
                    </div>
                </div>
            </div>
            
            <div class="cm-ms-json-container">
                <div class="cm-ms-json-header">
                    <span>元数据内容 (JSON)</span>
                </div>
                <pre class="cm-ms-json-body" id="cmMsJsonBody"></pre>
            </div>
        </div>
    </div>
    `;

    createBaseDialog('元数据分离器', html, [
        { text: '关闭', id: 'cmMsClose', cls: 'cm-btn-secondary', onClick: (ov, close) => close() }
    ], (ov) => {
        const uploadArea = ov.querySelector('#cmMsUploadArea');
        const fileInput = ov.querySelector('#cmMsFileInput');
        const resultArea = ov.querySelector('#cmMsResultArea');
        const imgPreview = ov.querySelector('#cmMsImagePreview');
        const fileNameEl = ov.querySelector('#cmMsFileName');
        const jsonBody = ov.querySelector('#cmMsJsonBody');
        const btnSaveJson = ov.querySelector('#cmMsBtnSaveJson');
        const btnSavePng = ov.querySelector('#cmMsBtnSavePng');
        const btnClear = ov.querySelector('#cmMsBtnClear');

        imgPreview.style.cursor = 'zoom-in';
        imgPreview.title = '点击查看大图';
        imgPreview.addEventListener('click', () => {
            if (!imgPreview.src) return;
            const lightbox = doc.createElement('div');
            lightbox.style.cssText = 'position:fixed;top:0;left:0;width:100vw;height:100vh;background:rgba(0,0,0,0.85);z-index:999999;display:flex;justify-content:center;align-items:center;cursor:zoom-out;backdrop-filter:blur(5px);';
            const img = doc.createElement('img');
            img.src = imgPreview.src;
            img.style.cssText = 'max-width:90vw;max-height:90vh;object-fit:contain;border-radius:4px;box-shadow:0 10px 30px rgba(0,0,0,0.5);';
            lightbox.appendChild(img);
            lightbox.onclick = () => lightbox.remove();
            doc.body.appendChild(lightbox);
        });

        const processFile = (file) => {
            if (!file || file.type !== 'image/png') {
                notify('请选择有效的 PNG 文件', 'error');
                return;
            }

            const reader = new FileReader();
            reader.onload = (e) => {
                try {
                    const arrayBuffer = e.target.result;
                    const jsonStr = extractCharDataFromPNG(arrayBuffer);
                    
                    currentFile = file;
                    currentJsonData = jsonStr;

                    // Update UI
                    imgPreview.src = window.URL.createObjectURL(file);
                    fileNameEl.textContent = file.name;
                    jsonBody.textContent = jsonStr;

                    uploadArea.style.display = 'none';
                    resultArea.style.display = 'flex';
                    
                    notify('解析成功', 'success');
                } catch (err) {
                    notify('解析失败: ' + err.message, 'error');
                }
            };
            reader.onerror = () => notify('文件读取失败', 'error');
            reader.readAsArrayBuffer(file);
        };

        // Click to upload
        uploadArea.addEventListener('click', () => fileInput.click());
        fileInput.addEventListener('change', (e) => {
            if (e.target.files.length > 0) {
                processFile(e.target.files[0]);
            }
            e.target.value = '';
        });

        // Drag and drop
        uploadArea.addEventListener('dragover', (e) => {
            e.preventDefault();
            e.stopPropagation();
            uploadArea.classList.add('drag-over');
        });
        uploadArea.addEventListener('dragleave', (e) => {
            e.preventDefault();
            e.stopPropagation();
            uploadArea.classList.remove('drag-over');
        });
        uploadArea.addEventListener('drop', (e) => {
            e.preventDefault();
            e.stopPropagation();
            uploadArea.classList.remove('drag-over');
            if (e.dataTransfer.files.length > 0) {
                processFile(e.dataTransfer.files[0]);
            }
        });

        // 屏蔽整个弹窗的全局拖拽事件，防止穿透触发底部酒馆原生或插件的导入
        ov.addEventListener('dragover', (e) => { e.preventDefault(); e.stopPropagation(); });
        ov.addEventListener('drop', (e) => { e.preventDefault(); e.stopPropagation(); });

        // Actions
        btnClear.addEventListener('click', () => {
            if (imgPreview.src) window.URL.revokeObjectURL(imgPreview.src);
            currentFile = null;
            currentJsonData = null;
            
            uploadArea.style.display = 'block';
            resultArea.style.display = 'none';
        });

        btnSaveJson.addEventListener('click', () => {
            if (!currentJsonData || !currentFile) return;
            const blob = new Blob([currentJsonData], { type: 'application/json' });
            const url = window.URL.createObjectURL(blob);
            const a = doc.createElement('a');
            a.href = url;
            const safeName = currentFile.name.replace(/\.png$/i, '');
            a.download = `${safeName}.json`;
            doc.body.appendChild(a);
            a.click();
            a.remove();
            window.URL.revokeObjectURL(url);
            notify('JSON文件已保存', 'success');
        });

        btnSavePng.addEventListener('click', () => {
            if (!currentFile) return;
            const url = window.URL.createObjectURL(currentFile);
            const a = doc.createElement('a');
            a.href = url;
            a.download = currentFile.name;
            doc.body.appendChild(a);
            a.click();
            a.remove();
            window.URL.revokeObjectURL(url);
            notify('原图文件已保存', 'success');
        });
    }, { width: '85vw', maxWidth: '1000px', stack: true });
}
