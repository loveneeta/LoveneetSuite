export interface GuideStep {
  stepNumber: number;
  title: string;
  instruction: string;
  tip?: string;
}

export interface GuideControl {
  name: string;
  type: "Button" | "Input" | "Dropdown" | "Checkbox" | "Toggle" | "Slider" | "File Picker";
  purpose: string;
  whenToUse: string;
}

export interface GuideTroubleshooting {
  issue: string;
  cause: string;
  solution: string;
}

export interface ToolUserGuide {
  id: string;
  title: string;
  badge: string;
  tagline: string;
  overview: {
    description: string;
    benefits: string[];
    useCases: string[];
  };
  beforeYouStart: {
    requiredInputs: string[];
    supportedFormats: string[];
    requiredStructure: string[];
    limitations: string[];
  };
  stepByStep: GuideStep[];
  controlsReference: GuideControl[];
  examples: {
    inputExample: string;
    outputExample: string;
    explanation: string;
  };
  troubleshooting: GuideTroubleshooting[];
  offlineAndRequirements: {
    worksOffline: boolean;
    localProcessing: boolean;
    internetDetails: string;
  };
}

export const USER_GUIDES: Record<string, ToolUserGuide> = {
  "image-extractor": {
    id: "image-extractor",
    title: "Image Extractor Pro",
    badge: "Original Media Engine",
    tagline: "Extract highest-quality original embedded images directly from Excel catalogues and PowerPoint decks.",
    overview: {
      description: "Image Extractor Pro reads internal OOXML ZIP media packages and legacy OLE2 Office streams directly to extract uncompressed, unresized original product photographs, icons, and illustrations with full transparency, color profile, and resolution preservation.",
      benefits: [
        "100% original embedded image quality — never uses rendered slide/sheet screenshots.",
        "Extracts from grouped shapes, multi-cell anchors, VML drawings, and cropped PowerPoint pictures while keeping original uncropped bytes.",
        "Automatic SHA-256 duplicate detection and quality classification (High / Medium / Low Resolution).",
        "Smart filename templates and automatic folder tree organization into Excel / PowerPoint / Source / Sheet or Slide.",
        "Exports detailed extraction reports in both XLSX and CSV formats."
      ],
      useCases: [
        "Extracting 500+ original product photos from vendor Excel catalogues.",
        "Recovering original full-res photography from PowerPoint buyer presentations.",
        "Filtering out small logos and exact duplicates across large multi-document batches."
      ]
    },
    beforeYouStart: {
      requiredInputs: ["One or more Excel (.xlsx, .xlsm, .xltx, .xltm, .xls) or PowerPoint (.pptx, .pptm, .ppt) files."],
      supportedFormats: ["Excel: .xlsx, .xlsm, .xltx, .xltm, .xls", "PowerPoint: .pptx, .pptm, .ppt"],
      requiredStructure: ["Any standard Excel workbook or PowerPoint presentation containing embedded media."],
      limitations: ["Linked external web URLs are skipped; only embedded images are extracted."]
    },
    stepByStep: [
      { stepNumber: 1, title: "Select Files or Folder", instruction: "Drag & drop Excel/PowerPoint files, pick individual files, or select an entire folder for batch extraction." },
      { stepNumber: 2, title: "Detect & Analyze Images", instruction: "Click 'Detect & Analyze Images'. A background worker inspects internal media packages and builds thumbnails and pixel-dimension reports." },
      { stepNumber: 3, title: "Preview & Filter", instruction: "Switch to Preview Gallery to inspect full-resolution photos, filter by format/quality/source, and select specific items." },
      { stepNumber: 4, title: "Choose Destination & Extract", instruction: "Select your local or network UNC destination folder (or export as ZIP) and click 'Extract Images'." }
    ],
    controlsReference: [
      { name: "Detect & Analyze Images", type: "Button", purpose: "Scans uploaded or local Office files without modifying originals.", whenToUse: "After adding source documents." },
      { name: "Browse Destination", type: "Button", purpose: "Opens native folder picker (or browser folder handle).", whenToUse: "To choose where extracted images are saved." },
      { name: "Filename Template", type: "Input", purpose: "Defines smart output names using tokens like {source}, {sheet_or_slide}, {seq}, {product_code}.", whenToUse: "Before running extraction." },
      { name: "Export XLSX / CSV Report", type: "Button", purpose: "Downloads complete audit report of extracted, skipped, and duplicate items.", whenToUse: "After inspection or extraction." }
    ],
    examples: {
      inputExample: "Catalogue_April.xlsx (3 sheets, 120 photos)\nPresentation_2026.pptx (24 slides, 60 photos)",
      outputExample: "Extracted Images/Excel/Catalogue_April/Sheet_1/Catalogue_April_Sheet1_IMG001.jpg\nExtracted Images/PowerPoint/Presentation_2026/Slide_5/Presentation_2026_Slide05_IMG001.png",
      explanation: "Each embedded image is saved byte-for-byte with smart sequential naming and full XLSX audit report."
    },
    troubleshooting: [
      { issue: "Some PowerPoint logos appear in the gallery", cause: "Logos on slide layouts or masters are detected separately.", solution: "Uncheck 'Include PowerPoint slide layout & master images' in Settings." },
      { issue: "Existing file was renamed with _1", cause: "Safe collision prevention is active by default so existing files are never overwritten.", solution: "Keep safe mode enabled or explicitly enable Overwrite in Settings." }
    ],
    offlineAndRequirements: {
      worksOffline: true,
      localProcessing: true,
      internetDetails: "Runs completely on your local Loveneet Suite server and Windows Desktop application."
    }
  },

  collector: {
    id: "collector",
    title: "File Collector & Bulk Image Compressor",
    badge: "Core Workflow",
    tagline: "Recursively scan nested subfolders, flatten and collect files with folder prefixing, and compress images on the fly.",
    overview: {
      description: "File Collector traverses deeply nested folder structures (e.g. Products > Category > Subcategory > Item.jpg), gathers all contained files into a single flat output folder, prefixes files with their parent folder hierarchy, and optionally optimizes image sizes while preserving original source files safely.",
      benefits: [
        "Eliminates hours of manual subfolder navigation and file copying.",
        "Generates clean, traceable filenames: 'Chairs-Wooden-Chair01.jpg'.",
        "Prevents accidental overwrites through smart duplicate resolution.",
        "Built-in multi-mode compression targets specific file sizes (e.g. 200 KB or 1 MB).",
        "Safe Copy-Only: Never modifies, moves, or deletes source files on disk."
      ],
      useCases: [
        "Flattening multi-category product photo folders for ERP / e-commerce upload.",
        "Collecting render batches distributed across 60+ collection folders into one catalog folder.",
        "Compressing high-resolution photo archives down to 1 MB for PowerPoint and email sharing."
      ]
    },
    beforeYouStart: {
      requiredInputs: ["A source directory containing files or nested subfolders."],
      supportedFormats: [
        "All file extensions: JPG, PNG, WEBP, BMP, TIFF, GIF, HEIC, AVIF, PDF, Excel, Word, PowerPoint, ZIP, DWG, and more.",
        "Image Compression supports: JPG, JPEG, PNG, WebP, BMP, TIFF, GIF, HEIC, AVIF."
      ],
      requiredStructure: [
        "Any directory structure at any depth (1 to 20+ levels of subfolders).",
        "If output folder is inside the input folder, the tool automatically nests into 'Collected_Files' to avoid self-copy loops."
      ],
      limitations: [
        "Web mode requires granting browser directory access via the 'Browse' button.",
        "Inaccessible system-locked or permission-denied files are skipped and reported in the export error log."
      ]
    },
    stepByStep: [
      {
        stepNumber: 1,
        title: "Choose Input and Output Folders",
        instruction: "Click 'Browse' next to Input Folder to select your source directory. The Output Folder defaults to a 'Collected_Files' subfolder inside your input directory. You can optionally change the Output Folder to any other location.",
        tip: "In the Windows Desktop App, you can select any drive (C:\\, D:\\, E:\\) directly."
      },
      {
        stepNumber: 2,
        title: "Configure File Collection Rules",
        instruction: "Ensure 'Include Subfolders' is checked to scan all nested depths. Leave 'Prefix with Subfolder Names' checked to retain folder context (e.g., 'Dining-Chairs-Vase01.jpg'). Set Duplicate Handling to 'Auto Rename' (recommended) to prevent overwriting identical filenames.",
        tip: "Auto Rename appends (1), (2), etc. to subsequent conflicting filenames."
      },
      {
        stepNumber: 3,
        title: "Configure Image Compression (Optional)",
        instruction: "Turn ON 'Enable Bulk Image Compression' if you want to optimize images during collection. Select Mode ('Target Size Goal' e.g. 1 MB, 'Reduce File Size' with Quality slider, or 'Resize + Compress').",
        tip: "Check 'Skip Images Already Below Target' so already optimized photos are left untouched."
      },
      {
        stepNumber: 4,
        title: "Scan Files First",
        instruction: "Click 'Scan Files' to run a dry-run analysis. The dashboard will show the total files found, total images, and duplicate count before any copy takes place."
      },
      {
        stepNumber: 5,
        title: "Start Collection",
        instruction: "Click 'Start Collection'. Watch file-by-file progress, copied count, compression space saved, and final status.",
        tip: "Click 'Open Output Folder' upon completion to view your collected files directly in Windows File Explorer."
      }
    ],
    controlsReference: [
      { name: "Input Folder", type: "Input", purpose: "Specifies the root directory to scan recursively.", whenToUse: "Always specify before scanning." },
      { name: "Browse (Input)", type: "Button", purpose: "Opens native Windows folder picker.", whenToUse: "To select the source directory without typing paths." },
      { name: "Output Folder", type: "Input", purpose: "Destination directory where collected files are copied.", whenToUse: "Optional; defaults to 'Collected_Files'." },
      { name: "Include Subfolders", type: "Checkbox", purpose: "Recursively scans all subfolders at any depth.", whenToUse: "Keep checked for nested folders." },
      { name: "Prefix with Subfolder Names", type: "Checkbox", purpose: "Prepends parent folder names to the output filename.", whenToUse: "Keep checked to avoid ambiguous names like 'IMG_01.jpg'." },
      { name: "Include Hidden Files", type: "Checkbox", purpose: "Includes dotfiles and hidden system files.", whenToUse: "Leave unchecked unless you need hidden configuration files." },
      { name: "Duplicate Filename Handling", type: "Dropdown", purpose: "Selects collision strategy: Auto Rename, Skip Duplicates, or Overwrite.", whenToUse: "Use Auto Rename for safety." },
      { name: "Enable Bulk Image Compression", type: "Toggle", purpose: "Compresses images during collection.", whenToUse: "When images are too large for PowerPoint or web upload." },
      { name: "Compression Mode", type: "Dropdown", purpose: "Choose Target Size (e.g. 1 MB), Reduce File Size (Quality %), or Resize Dimensions.", whenToUse: "Target Size is ideal for catalog guidelines." },
      { name: "Scan Files", type: "Button", purpose: "Performs dry-run count of eligible files, images, and duplicates.", whenToUse: "Before starting collection to verify file totals." },
      { name: "Start Collection", type: "Button", purpose: "Executes copy and compression operations.", whenToUse: "When ready to copy files." },
      { name: "Cancel", type: "Button", purpose: "Aborts active copying after the current file finishes.", whenToUse: "To stop a mistaken job." },
      { name: "Open Output Folder", type: "Button", purpose: "Opens Windows File Explorer directly to the output folder.", whenToUse: "After collection finishes." },
      { name: "Download Report (CSV)", type: "Button", purpose: "Exports detailed CSV log of all copied, skipped, and failed files.", whenToUse: "For auditing and error verification." }
    ],
    examples: {
      inputExample: "E:\\Products\\Chairs\\Wooden\\Chair01.jpg (12.4 MB)\nE:\\Products\\Tables\\Table01.jpg (8.2 MB)\nE:\\Products\\Chairs\\Metal\\Chair01.jpg (11.1 MB)",
      outputExample: "Collected_Files\\Chairs-Wooden-Chair01.jpg (842 KB — compressed)\nCollected_Files\\Tables-Table01.jpg (795 KB — compressed)\nCollected_Files\\Chairs-Metal-Chair01 (1).jpg (810 KB — auto-renamed & compressed)",
      explanation: "Subfolder hierarchy was prefixed to filenames, duplicate 'Chair01' was automatically renamed with '(1)', and high-res photos were compressed to under 1 MB."
    },
    troubleshooting: [
      {
        issue: "Input folder does not exist error in web browser",
        cause: "Web browser cloud backend cannot reach physical drive letters like E:\\ directly without user permission.",
        solution: "Click the 'Browse' button to select the folder through the browser's folder dialog, or run the native Windows Desktop App which has direct disk access."
      },
      {
        issue: "Permission denied writing files",
        cause: "Destination folder is in a read-only directory or owned by another Windows process.",
        solution: "Choose an output folder in your User directory or Desktop, or close apps that have files locked."
      },
      {
        issue: "Images did not compress",
        cause: "Image was already smaller than target size, or format was unsupported vector/raw.",
        solution: "Check target size settings; ensure image format is JPG, PNG, WebP, BMP, or TIFF."
      }
    ],
    offlineAndRequirements: {
      worksOffline: true,
      localProcessing: true,
      internetDetails: "In the Windows Desktop App, scanning, file copying, and image compression run 100% locally and offline without internet. In web mode, processing runs in your browser via File System Access API."
    }
  },

  convert: {
    id: "convert",
    title: "Format-Aware PDF & Image Converter",
    badge: "Offline Optimization",
    tagline: "Convert PDF documents and bulk images to JPG, PNG, WebP, BMP, and TIFF with true sRGB color fidelity, high DPI resolution, and smart compression.",
    overview: {
      description: "Convert PDF documents and single images or bulk photo batches across JPG, PNG, WebP, BMP, and TIFF formats. Automatically splits multi-page PDFs into high-resolution images rendered at your choice of 72, 150, 200, or 300 DPI. Employs format-aware compression that protects sRGB color accuracy, dynamic range, and sharp text while dramatically cutting file sizes. Features four intelligent optimization modes, aspect-ratio locked resizing, and a real-time side-by-side inspection view with 1:1 pixel zoom.",
      benefits: [
        "PDF to Image Conversion: Render multi-page PDF documents into crisp individual JPG, PNG, WEBP, BMP, or TIFF images 100% offline.",
        "Adjustable PDF Render DPI: Choose from 72 DPI (Draft), 150 DPI (Web & Screens), 200 DPI (Sharp Text - Recommended), or 300 DPI (Ultra Print Studio Quality).",
        "True Color Engine: Zero washed-out tones, color shifting, or banding. Preserves full sRGB profiles and EXIF orientation.",
        "Preserves Transparency: Maintains 32-bit transparent alpha channels for PNG and WebP, applying clean white backgrounds only when saving to JPEG.",
        "4 Optimization Modes: Balanced Quality (92% default), Target File Size (e.g. 500 KB bounded search), Percentage Reduction, or Exact Lossless Mode.",
        "Smart Resizing: Resizing is disabled by default to preserve original resolution. When enabled, Aspect Ratio Lock calculates width/height automatically.",
        "Live Before & After Inspection: Side-by-side visual comparison with live file size readout, reduction percentage, and 1:1 detail zoom.",
        "100% Offline-First: Executes entirely in your browser or desktop app with zero server calls, zero timeouts, and complete privacy."
      ],
      useCases: [
        "Converting multi-page PDF contracts, catalogs, or invoices into crisp JPG, PNG, or WebP images.",
        "Compressing 5-15 MB master product photos down to ~500 KB for catalog, web, and presentation use without color distortion.",
        "Converting heavy uncompressed PNG, BMP, or TIFF files into modern high-efficiency WebP or JPEG.",
        "Bulk resizing product lines to standard heights while locking aspect ratios.",
        "Inspecting fine wood grain, stitching, and product details with 1:1 zoom before batch downloading."
      ]
    },
    beforeYouStart: {
      requiredInputs: ["One or more PDF documents (.pdf) or image files (JPG, PNG, WebP, BMP, TIFF, HEIC/HEIF)."],
      supportedFormats: ["PDF (.pdf)", "JPG / JPEG", "PNG", "WEBP", "BMP", "TIFF", "HEIC/HEIF."],
      requiredStructure: ["Loose PDF or image files. Multiple files can be selected or dragged together."],
      limitations: [
        "Target File Size mode uses a safe quality floor (45%) to guarantee images never suffer from severe compression artifacts.",
        "JPEG does not support alpha transparency; transparent PNG backgrounds are filled with pure white."
      ]
    },
    stepByStep: [
      {
        stepNumber: 1,
        title: "Choose Files (PDF or Images)",
        instruction: "Drag and drop your PDF documents or images into the dropzone or click to browse. You can toggle between 'All Images & PDF' and 'PDF to Image Mode'. Multi-page PDFs are automatically split into high-resolution pages."
      },
      {
        stepNumber: 2,
        title: "Select Output Format",
        instruction: "Choose your target format (JPG, PNG, WebP, BMP, TIFF). JPG is optimal for documents and photographs, while PNG and WebP provide lossless rendering with alpha transparency.",
        tip: "Selecting PNG, BMP, or TIFF automatically selects Lossless Mode for exact pixel fidelity."
      },
      {
        stepNumber: 3,
        title: "Configure PDF DPI & Optimization",
        instruction: "For PDFs, select your desired render resolution (200 DPI recommended for sharp text, 300 DPI for print). Pick your compression strategy (Balanced Quality 92%, Target File Size, Percentage Reduction, or Lossless)."
      },
      {
        stepNumber: 4,
        title: "Configure Optional Resizing",
        instruction: "Resizing is OFF by default. If you need to scale dimensions, check 'Enable Image Resizing'. Enter Width or Height—the other dimension calculates automatically when Aspect Ratio is locked.",
        tip: "Use the 100%, 75%, 50%, or 25% scale preset buttons for rapid proportional resizing."
      },
      {
        stepNumber: 5,
        title: "Inspect Before & After Preview",
        instruction: "Inspect the side-by-side preview on the right. Toggle '1:1 Zoom' to inspect fine wood grain, text, and edges up close. Click 'Save this image' to download an individual result immediately."
      },
      {
        stepNumber: 6,
        title: "Convert and Download",
        instruction: "Click 'Convert & Download'. If 1 or 2 files are converted, they are downloaded directly to your device without a ZIP archive; if more than 2 files are converted, they are automatically packaged into 'converted_images.zip'."
      }
    ],
    controlsReference: [
      { name: "Dropzone / Choose Images", type: "File Picker", purpose: "Selects one or more images from your device.", whenToUse: "Step 1." },
      { name: "Output Format", type: "Dropdown", purpose: "Chooses target format (JPG, WEBP, PNG, BMP, TIFF).", whenToUse: "Step 2." },
      { name: "Balanced Quality", type: "Button", purpose: "Optimizes image at 92% quality preserving fine textures.", whenToUse: "Standard catalog & photo workflow." },
      { name: "Target File Size", type: "Button", purpose: "Executes bounded search to reach target KB/MB without degrading quality below 45%.", whenToUse: "When hitting strict file upload caps (e.g. 500 KB)." },
      { name: "Percentage Reduction", type: "Button", purpose: "Reduces file size by a fixed percentage (e.g. 50%).", whenToUse: "When uniform batch size reduction is needed." },
      { name: "Lossless Mode", type: "Button", purpose: "Preserves exact pixel values without lossy compression.", whenToUse: "For technical drawings, graphics, and PNGs." },
      { name: "Quality Slider", type: "Slider", purpose: "Adjusts compression level with visual studio-grade guidance.", whenToUse: "Under Balanced Quality mode." },
      { name: "Enable Image Resizing", type: "Checkbox", purpose: "Enables custom pixel scaling (disabled by default to preserve resolution).", whenToUse: "When output dimensions must be changed." },
      { name: "Aspect Ratio Lock", type: "Toggle", purpose: "Locks proportion so changing width auto-updates height.", whenToUse: "Prevents image distortion and stretching." },
      { name: "1:1 Zoom", type: "Toggle", purpose: "Enlarges preview to actual pixel scale for fine texture inspection.", whenToUse: "Before finalizing batch export." },
      { name: "Save this image", type: "Button", purpose: "Immediately downloads the currently inspected image.", whenToUse: "For single-file quick conversions." },
      { name: "Convert & Download", type: "Button", purpose: "Downloads 1-2 images directly, or packages >2 images into converted_images.zip.", whenToUse: "Final step." }
    ],
    examples: {
      inputExample: "ProductPhoto.png (4.8 MB, 2400 × 1600 px)",
      outputExample: "converted_images.zip containing:\nProductPhoto.jpg (480 KB, 2400 × 1600 px, -90% file size reduction)",
      explanation: "Colors, wood grain, and original 2400x1600 resolution were preserved with zero color shift, while saving 90% disk space."
    },
    troubleshooting: [
      {
        issue: "My converted image has a white background instead of transparent",
        cause: "You converted a transparent PNG to JPEG. The JPEG format does not support transparency.",
        solution: "Select WebP or PNG as the output format if transparency is required."
      },
      {
        issue: "Target size could not reach exact desired KB",
        cause: "The image contains high entropy (complex patterns or details) and reducing quality further would cause severe banding or blurriness.",
        solution: "The engine clamps quality at a safe floor (45%) to prevent color and edge degradation. To achieve even smaller files, enable resizing and scale dimensions down."
      },
      {
        issue: "Heic / iPhone photo could not be read",
        cause: "Browser or OS lacks hardware HEIC codec.",
        solution: "Convert the image on iOS to JPG before transferring, or use modern Web browsers supporting HEIC decoding."
      }
    ],
    offlineAndRequirements: {
      worksOffline: true,
      localProcessing: true,
      internetDetails: "100% offline-first. Image processing runs entirely inside the browser or native desktop application using HTML5 Canvas and sRGB color profile management. No images are sent to any external server."
    }
  },

  organize: {
    id: "organize",
    title: "Image Organizer",
    badge: "Catalog Sorting",
    tagline: "Match image filenames with Excel catalog data and organize them into structured folder hierarchies.",
    overview: {
      description: "Image Organizer reads an Excel spreadsheet containing product metadata (SKUs, collections, categories, keep/delete flags) and a ZIP archive of product images. It matches each image with its corresponding spreadsheet row, sorts the files into organized folders according to your chosen strategy, and exports a clean ZIP archive.",
      benefits: [
        "Sorts thousands of raw camera images into clean buyer/catalog folders in seconds.",
        "Separates approved KEEP images from rejected DELETE images automatically.",
        "Generates multi-level nested folders based on category, collection, or product hierarchy.",
        "Original images remain safe inside your original archive."
      ],
      useCases: [
        "Organizing raw photoshoot dumps into buyer-ready collection directories.",
        "Filtering out sample selection rejects marked 'DELETE' in Excel.",
        "Creating multi-tier folder trees (e.g. Living > Tables > Coffee Tables > SKU)."
      ]
    },
    beforeYouStart: {
      requiredInputs: [
        "An Excel spreadsheet (.xlsx or .xlsm) with product codes and folder categories.",
        "A ZIP archive (.zip) containing the images to be organized."
      ],
      supportedFormats: ["Excel (.xlsx, .xlsm)", "ZIP Archive (.zip) containing images."],
      requiredStructure: [
        "Excel column mapping defaults:\n• Mode 1: Uses Columns G to Q for nested directory levels.\n• Mode 2: Sorts by KEEP / DELETE status, then collection name.\n• Mode 3: Sorts by KEEP / DELETE status, then Column H hierarchy.",
        "Image filenames in the ZIP must match product codes or image names listed in Excel."
      ],
      limitations: ["Image filenames must match the codes specified in the Excel sheet."]
    },
    stepByStep: [
      {
        stepNumber: 1,
        title: "Upload Product Spreadsheet",
        instruction: "Click 'Choose Excel workbook' and select your .xlsx or .xlsm file containing product rows."
      },
      {
        stepNumber: 2,
        title: "Upload Images Archive",
        instruction: "Compress your source image folder into a .zip archive and select it under 'Choose images ZIP'."
      },
      {
        stepNumber: 3,
        title: "Select Folder Structure Mode",
        instruction: "Choose your organization mode:\n• Mode 1: Nested folders (uses Excel columns G to Q).\n• Mode 2: KEEP / DELETE + collection.\n• Mode 3: KEEP / DELETE + custom levels (column H)."
      },
      {
        stepNumber: 4,
        title: "Organize and Download",
        instruction: "Click 'Organize & download ZIP'. The system processes each image and returns 'organized_images.zip' with your structured folders."
      }
    ],
    controlsReference: [
      { name: "Choose Excel workbook", type: "File Picker", purpose: "Selects product data spreadsheet (.xlsx, .xlsm).", whenToUse: "Step 1." },
      { name: "Choose images ZIP", type: "File Picker", purpose: "Selects source images zipped together.", whenToUse: "Step 2." },
      { name: "Nested folders (Mode 1)", type: "Dropdown", purpose: "Builds deep multi-tier folders from columns G through Q.", whenToUse: "When catalog requires deep categorization." },
      { name: "KEEP / DELETE + collection (Mode 2)", type: "Dropdown", purpose: "Sorts into KEEP vs DELETE folders, sub-sorted by collection.", whenToUse: "For buyer selections and approvals." },
      { name: "KEEP / DELETE + custom levels (Mode 3)", type: "Dropdown", purpose: "Sorts into KEEP vs DELETE, sub-sorted by Column H hierarchy.", whenToUse: "When custom taxonomy is present in column H." },
      { name: "Organize & download ZIP", type: "Button", purpose: "Starts matching and produces downloadable organized ZIP.", whenToUse: "When files and mode are selected." }
    ],
    examples: {
      inputExample: "Excel row: SKU 'CH-101', Status 'KEEP', Collection 'Autumn 2026'\nImage archive: 'CH-101.jpg', 'TB-202.jpg'",
      outputExample: "organized_images.zip:\n  KEEP/\n    Autumn 2026/\n      CH-101.jpg\n  DELETE/\n    ...",
      explanation: "Images were sorted into KEEP/DELETE root folders, then grouped by collection."
    },
    troubleshooting: [
      {
        issue: "No images organized or empty folders in ZIP",
        cause: "Image filenames in the ZIP do not match product codes or image names in Excel.",
        solution: "Verify that image filenames (e.g. 'CH101.jpg') match the text in your Excel SKU/Image column."
      },
      {
        issue: "Corrupt ZIP file error",
        cause: "ZIP archive was partially uploaded or created with incompatible compression.",
        solution: "Re-zip the images folder using standard Windows 'Send to -> Compressed (zipped) folder'."
      }
    ],
    offlineAndRequirements: {
      worksOffline: true,
      localProcessing: true,
      internetDetails: "Runs locally on your computer in desktop mode. Web version processes via local webapp server."
    }
  },

  ppt: {
    id: "ppt",
    title: "PowerPoint Exporter",
    badge: "Slide Rendering",
    tagline: "Batch export PowerPoint slides into high-resolution JPG, PNG, and WebP images.",
    overview: {
      description: "PowerPoint Exporter renders each slide of uploaded .ppt and .pptx presentations into standalone, high-quality images. It supports multi-format exporting (JPG, PNG, WebP) simultaneously, adjustable quality, and automatic naming using text extracted before a '|' delimiter on slides.",
      benefits: [
        "Converts entire slide decks into high-res images in one click.",
        "Exports multiple formats at once (e.g. JPG for printing + WebP for catalog flipbooks).",
        "Preserves slide fonts, shapes, and exact layouts.",
        "Automatic naming from slide headings."
      ],
      useCases: [
        "Generating slide image assets for online flipbooks and digital catalogs.",
        "Extracting slide designs for social media and customer email previews.",
        "Archiving presentations as universal image packages."
      ]
    },
    beforeYouStart: {
      requiredInputs: ["One or more PowerPoint presentations (.ppt or .pptx)."],
      supportedFormats: [".pptx (PowerPoint 2007+), .ppt (PowerPoint 97-2003)."],
      requiredStructure: ["Standard presentation files."],
      limitations: [
        "Slide text before a '|' delimiter can be used as the filename.",
        "Server-rendered presentations require LibreOffice on the host."
      ]
    },
    stepByStep: [
      {
        stepNumber: 1,
        title: "Choose Presentations",
        instruction: "Click 'Choose PowerPoint files' and select one or more .ppt or .pptx presentations from your device."
      },
      {
        stepNumber: 2,
        title: "Select Export Formats",
        instruction: "Check one or more formats: High-quality JPG, PNG, and/or WEBP.",
        tip: "You can select all three formats simultaneously to produce all variants in one ZIP."
      },
      {
        stepNumber: 3,
        title: "Adjust WEBP Quality",
        instruction: "Use the WEBP quality slider (default 95%) to tune file size."
      },
      {
        stepNumber: 4,
        title: "Export Slides",
        instruction: "Click 'Export slides & download ZIP'. The rendered slides will download in 'powerpoint_exports.zip'."
      }
    ],
    controlsReference: [
      { name: "Choose PowerPoint files", type: "File Picker", purpose: "Selects .ppt or .pptx files.", whenToUse: "Step 1." },
      { name: "High-quality JPG", type: "Checkbox", purpose: "Renders slides as crisp JPEG images.", whenToUse: "For standard distribution and emails." },
      { name: "PNG", type: "Checkbox", purpose: "Renders lossless PNG slide images.", whenToUse: "When maximum crispness and graphics fidelity are required." },
      { name: "WEBP", type: "Checkbox", purpose: "Renders lightweight WebP images.", whenToUse: "For website flipbooks and digital catalogs." },
      { name: "WEBP quality", type: "Slider", purpose: "Adjusts WebP compression quality from 10% to 100%.", whenToUse: "When tuning output file size." },
      { name: "Export slides & download ZIP", type: "Button", purpose: "Initiates slide rendering and downloads ZIP archive.", whenToUse: "When settings are configured." }
    ],
    examples: {
      inputExample: "Presentation: 'Noble_Catalog_2026.pptx' (24 slides)",
      outputExample: "powerpoint_exports.zip containing:\n  Noble_Catalog_2026_Slide_01.jpg\n  Noble_Catalog_2026_Slide_01.webp\n  Noble_Catalog_2026_Slide_02.jpg\n  ...",
      explanation: "Each slide was rendered at high DPI into selected formats and packed into a single download."
    },
    troubleshooting: [
      {
        issue: "LibreOffice required error",
        cause: "Server-side rendering engine requires LibreOffice for headless PPTX conversion.",
        solution: "Ensure LibreOffice is installed on the server or use modern PPTX files."
      },
      {
        issue: "Missing custom presentation fonts",
        cause: "Presentation uses non-standard fonts not embedded in the PPTX file.",
        solution: "In PowerPoint, go to File -> Options -> Save -> 'Embed fonts in the file' before exporting."
      }
    ],
    offlineAndRequirements: {
      worksOffline: true,
      localProcessing: true,
      internetDetails: "Runs locally on your workstation or internal local server without external internet access."
    }
  },

  "pdf-excel": {
    id: "pdf-excel",
    title: "PO PDF to Excel Converter",
    badge: "OCR & Document Extraction",
    tagline: "Extract purchase orders, sales orders, and quotation PDFs into a structured 27-column Excel template.",
    overview: {
      description: "PO PDF to Excel extracts critical manufacturing and purchasing fields from purchase order and quotation PDFs. It parses Customer Name, Sales Order (SO) Number, Multi-Quantities, Item Codes, Dimensions (Length, Width, Height), Board Ply, and Box Types, and outputs them into a 27-column Bulk Calculation Template Excel sheet with corporate blue styling, auto-filters, and frozen headers.",
      benefits: [
        "Eliminates manual re-typing of purchase order items.",
        "Extracts dimensions, quantities, and box types automatically.",
        "Interactive grid highlights low-confidence values ('review' vs 'high') for quick human validation.",
        "Inline editable grid cells allow editing dimensions before exporting.",
        "Automatically saves extracted rows to local SQLite database in desktop mode."
      ],
      useCases: [
        "Converting Noble Art and Craft House purchase orders into costing spreadsheets.",
        "Extracting dimension tables from quotation PDFs for packaging calculations.",
        "Creating bulk ERP import files from PDF purchase orders."
      ]
    },
    beforeYouStart: {
      requiredInputs: ["One or more purchase order or quotation PDF documents."],
      supportedFormats: [".pdf (both text-based digital PDFs and scanned image PDFs with OCR)."],
      requiredStructure: ["Standard PO documents containing item codes, dimensions, and quantities."],
      limitations: [
        "Highly degraded or blurry scans may produce 'review' confidence ratings and require quick manual verification in the grid."
      ]
    },
    stepByStep: [
      {
        stepNumber: 1,
        title: "Upload PDF Documents",
        instruction: "Drag and drop one or more PDF purchase orders into the dropzone or click to browse files."
      },
      {
        stepNumber: 2,
        title: "Extract PO Data",
        instruction: "Click 'Convert all to Excel'. The extractor parses text streams and extracts SO numbers, item codes, dimensions, quantities, and board plies."
      },
      {
        stepNumber: 3,
        title: "Review and Edit Grid Rows",
        instruction: "Check rows marked with a yellow 'review' badge. Click any cell (SO, Item Code, Qty, L, W, H, Ply, Type) to edit the value directly.",
        tip: "The review counter shows how many fields need a quick glance before exporting."
      },
      {
        stepNumber: 4,
        title: "Export to Excel",
        instruction: "Choose your export format:\n• 'Export Combined Excel': Merges all PDFs into one master spreadsheet.\n• 'Export Separate Excel files': Generates an individual Excel file for each PDF.",
        tip: "In desktop mode, extracted records are also automatically saved to your local SQLite database."
      }
    ],
    controlsReference: [
      { name: "Choose PO PDF files", type: "File Picker", purpose: "Selects PDF purchase orders to extract.", whenToUse: "Step 1." },
      { name: "Convert all to Excel", type: "Button", purpose: "Runs text and OCR extraction on all loaded PDFs.", whenToUse: "When PDFs are loaded." },
      { name: "Grid cell editors", type: "Input", purpose: "Allows direct inline modification of extracted values.", whenToUse: "When a review badge appears or a value needs correction." },
      { name: "Export Combined Excel", type: "Button", purpose: "Downloads a 27-column Excel workbook combining all PDF rows.", whenToUse: "For bulk production costing." },
      { name: "Export Separate Excel files", type: "Button", purpose: "Downloads a separate .xlsx file for each source PDF.", whenToUse: "When keeping PO records segregated by order." }
    ],
    examples: {
      inputExample: "PO_12345.pdf with text: 'SO/600 Item: W-CHAIR Qty: 400 Dim: 18x16x34 PLY: 5 Type: DF'",
      outputExample: "Excel Row:\nCustomer: Noble Art And Craft House\nSO: 600\nItem Code: W-CHAIR\nQty: 400\nL: 18, W: 16, H: 34, Ply: 5, Type: DF",
      explanation: "Data was parsed, mapped into standard manufacturing template columns, and styled with corporate header fills."
    },
    troubleshooting: [
      {
        issue: "Row has yellow 'review' confidence badge",
        cause: "Text in PDF had unusual spacing or was a low-resolution scan.",
        solution: "Click directly on the cell in the table to verify or type the correct dimension."
      },
      {
        issue: "No item rows found in PDF",
        cause: "PDF is an image scan without an embedded text layer.",
        solution: "Wait a few seconds for optical character recognition (OCR) worker to complete rendering, or verify PDF is readable."
      }
    ],
    offlineAndRequirements: {
      worksOffline: true,
      localProcessing: true,
      internetDetails: "Runs 100% locally in your browser and desktop app using pdfjs-dist and local WebAssembly OCR. No PDF data leaves your computer."
    }
  },

  "excel-ppt": {
    id: "excel-ppt",
    title: "Excel to Catalogue PPT Generator",
    badge: "Automation",
    tagline: "Generate presentation-ready product catalogues in PowerPoint from an Excel spreadsheet and image folder.",
    overview: {
      description: "Excel to Catalogue PPT turns rows of product information in an Excel spreadsheet into a beautifully laid out, formatted PowerPoint presentation. It matches product SKUs with corresponding image files, automatically formats titles, dimensions, prices, materials, and collection names, and embeds high-resolution photos into slides.",
      benefits: [
        "Creates a 50+ slide product catalogue in seconds instead of hours of manual copy-paste.",
        "Automatic image matching: Finds photos by SKU or filename without manual insertion.",
        "Customizable layouts: 1 product per slide, 2 products per slide, or 4 products per slide.",
        "Professional styling with customizable color palettes, slide dimensions, and typography."
      ],
      useCases: [
        "Generating seasonal buyer catalogues (Autumn/Spring furniture collections).",
        "Creating client quotation decks with embedded product photos and specs.",
        "Exporting trade show product line-up presentations."
      ]
    },
    beforeYouStart: {
      requiredInputs: [
        "An Excel spreadsheet (.xlsx, .xls) containing product data.",
        "A directory or ZIP archive containing product photos."
      ],
      supportedFormats: ["Excel (.xlsx, .xls)", "Images: JPG, PNG, WebP."],
      requiredStructure: [
        "Excel must include at least: SKU / Item Code and Image Name (or photos named after the SKU).",
        "Optional columns: Product Title, Collection, Dimensions, Material, Finish, Price, Description."
      ],
      limitations: ["Images must be accessible on your drive or in the uploaded archive."]
    },
    stepByStep: [
      {
        stepNumber: 1,
        title: "Upload Excel Spreadsheet",
        instruction: "Select your product workbook (.xlsx or .xls). The tool will read the sheet names and columns."
      },
      {
        stepNumber: 2,
        title: "Select Product Images",
        instruction: "In desktop mode, click 'Browse' to select your images folder. In web mode, select your images ZIP archive or image files."
      },
      {
        stepNumber: 3,
        title: "Map Excel Columns",
        instruction: "Verify the column dropdowns match your sheet headers: SKU/Code, Title, Collection, Dimensions, Material, Price, and Image filename."
      },
      {
        stepNumber: 4,
        title: "Choose Layout & Styling",
        instruction: "Select products per slide (1, 2, or 4), slide ratio (16:9 widescreen or 4:3 standard), and color accents."
      },
      {
        stepNumber: 5,
        title: "Generate Presentation",
        instruction: "Click 'Generate Catalogue PPT'. The presentation is generated and downloaded as a .pptx file."
      }
    ],
    controlsReference: [
      { name: "Choose Excel workbook", type: "File Picker", purpose: "Uploads spreadsheet containing product rows.", whenToUse: "Step 1." },
      { name: "Product Images", type: "File Picker", purpose: "Folder or archive containing product images.", whenToUse: "Step 2." },
      { name: "Worksheet selector", type: "Dropdown", purpose: "Selects which tab of the Excel file to read.", whenToUse: "When workbook has multiple sheets." },
      { name: "Header Row Number", type: "Input", purpose: "Specifies which row contains column titles (default: 1).", whenToUse: "If sheet has blank rows at top." },
      { name: "Column Mappings", type: "Dropdown", purpose: "Maps Excel columns to catalogue slide fields.", whenToUse: "To link data to slide cards." },
      { name: "Products per Slide", type: "Dropdown", purpose: "Sets slide density (1, 2, or 4 products per slide).", whenToUse: "Choose based on catalog format." },
      { name: "Generate Catalogue PPT", type: "Button", purpose: "Builds and downloads the completed .pptx file.", whenToUse: "When mappings and files are ready." }
    ],
    examples: {
      inputExample: "Excel: SKU 'WD-401', Title 'Oak Dining Table', Price '$450', Image 'WD-401.jpg'\nFolder: contains 'WD-401.jpg'",
      outputExample: "Generated PPTX: Slide with high-res photo of Oak Dining Table on left, styled metadata card on right.",
      explanation: "Product data was merged with matched photo into a professional branded slide."
    },
    troubleshooting: [
      {
        issue: "Images missing on generated slides",
        cause: "Image filename in Excel does not match photo name in folder, or image folder was not selected.",
        solution: "Ensure filenames in Excel (e.g. 'Chair01.jpg') match photo filenames exactly."
      },
      {
        issue: "Column names not showing in dropdowns",
        cause: "Header row number is incorrect.",
        solution: "Set Header Row Number to the exact row where your column titles start."
      }
    ],
    offlineAndRequirements: {
      worksOffline: true,
      localProcessing: true,
      internetDetails: "Works 100% offline. Presentations are generated locally using client-side or desktop PPTX generation libraries."
    }
  },

  "ppt-excel": {
    id: "ppt-excel",
    title: "PPT to Excel with Images",
    badge: "Reverse Catalog",
    tagline: "Extract text, tables, and embedded product images from PowerPoint slides into an Excel spreadsheet.",
    overview: {
      description: "PPT to Excel extracts content from existing PowerPoint presentations back into an editable Excel spreadsheet. It extracts slide text boxes, tables, and embedded high-res images, places product photo thumbnails directly into Excel cells using ExcelJS, and allows visual review before exporting.",
      benefits: [
        "Recovers lost product data and catalogs from slide decks.",
        "Embeds visual image thumbnails directly inside Excel rows.",
        "Recognizes baked-in slide text via OCR with smart header/footer filtering.",
        "Allows direct spreadsheet review and row filtering before export."
      ],
      useCases: [
        "Converting legacy supplier PowerPoint catalogues into master product Excel sheets.",
        "Extracting product images and descriptions from buyer presentations.",
        "Creating image-enabled inventory sheets from sales decks."
      ]
    },
    beforeYouStart: {
      requiredInputs: ["One or more PowerPoint presentations (.pptx)."],
      supportedFormats: [".pptx (PowerPoint 2007+ XML format)."],
      requiredStructure: ["Slides containing product photos, text boxes, or specification tables."],
      limitations: [".ppt (binary 97-2003) must first be saved as .pptx in PowerPoint."]
    },
    stepByStep: [
      {
        stepNumber: 1,
        title: "Choose Presentation",
        instruction: "Select or drag and drop your .pptx presentation file."
      },
      {
        stepNumber: 2,
        title: "Select Extraction Options",
        instruction: "Choose whether to extract slide text, embedded pictures, tables, and enable OCR for image-only slides."
      },
      {
        stepNumber: 3,
        title: "Review Extracted Data",
        instruction: "Inspect the interactive preview table showing slide thumbnails, detected titles, codes, and text."
      },
      {
        stepNumber: 4,
        title: "Export to Excel",
        instruction: "Click 'Export to Excel with Images'. The workbook will download with image thumbnails embedded inside rows."
      }
    ],
    controlsReference: [
      { name: "Choose presentation file", type: "File Picker", purpose: "Selects .pptx file to extract.", whenToUse: "Step 1." },
      { name: "Extract Slide Text", type: "Checkbox", purpose: "Extracts text from all slide text boxes.", whenToUse: "Checked by default." },
      { name: "Extract Embedded Images", type: "Checkbox", purpose: "Extracts photos embedded inside slides.", whenToUse: "Checked by default." },
      { name: "Extract Tables", type: "Checkbox", purpose: "Extracts PowerPoint table data as rows.", whenToUse: "When slides contain spec tables." },
      { name: "Enable OCR", type: "Checkbox", purpose: "Performs optical character recognition on text rendered inside pictures.", whenToUse: "When text is part of the image." },
      { name: "Export to Excel with Images", type: "Button", purpose: "Generates and downloads the final .xlsx workbook.", whenToUse: "After reviewing extraction preview." }
    ],
    examples: {
      inputExample: "Catalogue slide with photo of 'Noble Vase', SKU 'NV-10', Material 'Ceramic', Size '12x12x30'",
      outputExample: "Excel row with Thumbnail image in Col A, NV-10 in Col B, Noble Vase in Col C, Specs in Col D.",
      explanation: "PowerPoint visual content was parsed and structured into a standard Excel database table."
    },
    troubleshooting: [
      {
        issue: "File format not supported error",
        cause: "Uploaded file is a legacy binary .ppt file instead of .pptx.",
        solution: "Open the file in PowerPoint and choose File -> Save As -> PowerPoint Presentation (.pptx)."
      },
      {
        issue: "Images do not show inside Excel",
        cause: "Excel viewer does not support embedded drawings.",
        solution: "Open the exported file in Microsoft Excel or Google Sheets, which fully render embedded images."
      }
    ],
    offlineAndRequirements: {
      worksOffline: true,
      localProcessing: true,
      internetDetails: "Runs locally in browser and desktop using JSZip and ExcelJS. No slide content is transmitted across the internet."
    }
  },

  dashboard: {
    id: "dashboard",
    title: "Loveneet Business Suite Overview",
    badge: "Suite Guide",
    tagline: "Your comprehensive manufacturing, purchasing, catalog, and image workflow platform.",
    overview: {
      description: "Loveneet Suite is a dual-platform business application designed for product manufacturers, export houses, and merchandisers. It integrates 7 core workflow tools covering file flattening, image compression, catalog generation, PO data extraction, presentation rendering, and Excel synchronization.",
      benefits: [
        "Dual-Platform: Runs both as an offline-first Windows Desktop application and as a Web app on Vercel.",
        "Persistent Local Database: SQLite database stores PO extraction records, file collection jobs, and application settings locally.",
        "One-Click Updates: In-app updates download and install automatically via GitHub Releases.",
        "Privacy & Data Safety: All file processing and compression run locally without external cloud dependencies."
      ],
      useCases: [
        "End-to-end catalog production from photos to customer presentation.",
        "Processing bulk purchase orders and calculating box manufacturing metrics.",
        "Organizing raw photo folders across 60+ collection tiers for buyers."
      ]
    },
    beforeYouStart: {
      requiredInputs: ["Files relevant to the specific mini-app you choose."],
      supportedFormats: ["Images, PDFs, Excel workbooks, PowerPoint files, ZIP archives."],
      requiredStructure: ["Standard product directories and spreadsheets."],
      limitations: ["Desktop mode recommended for direct drive access (C:\\, D:\\, E:\\)."]
    },
    stepByStep: [
      {
        stepNumber: 1,
        title: "Choose a Workflow Tool",
        instruction: "Select any mini-app from the left sidebar or the tool grid on the dashboard."
      },
      {
        stepNumber: 2,
        title: "Follow Tool Instructions",
        instruction: "Click 'How to Use' at the top-right of any tool at any time to open its comprehensive guide."
      },
      {
        stepNumber: 3,
        title: "Manage Database & Backups",
        instruction: "Click 'Settings & Database' in the bottom-left sidebar to view local SQLite statistics, download database backups, or check for software updates."
      }
    ],
    controlsReference: [
      { name: "Tool Grid / Sidebar", type: "Button", purpose: "Navigates between the 7 specialized mini-apps.", whenToUse: "To switch workflows." },
      { name: "How to Use", type: "Button", purpose: "Opens this interactive user guide for the active tool.", whenToUse: "Whenever you need step-by-step help." },
      { name: "Settings & Database", type: "Button", purpose: "Opens local database stats, backup/restore, and auto-updater.", whenToUse: "For maintenance and updates." },
      { name: "Status Indicator", type: "Badge", purpose: "Displays Desktop vs Web runtime and online/offline connectivity.", whenToUse: "To check platform state." }
    ],
    examples: {
      inputExample: "Product PDFs, PPTX decks, raw photos, Excel spreadsheets.",
      outputExample: "Clean cost calculation templates, organized image folders, PowerPoint catalogs, and compressed media.",
      explanation: "Loveneet Suite connects each phase of your product data lifecycle."
    },
    troubleshooting: [
      {
        issue: "How do I switch between desktop and web?",
        cause: "Suite runs as a native Windows app or via browser.",
        solution: "Use the desktop installer 'LoveneetSuite-Setup.exe' for full drive access, or use the web URL for browser access on other devices."
      }
    ],
    offlineAndRequirements: {
      worksOffline: true,
      localProcessing: true,
      internetDetails: "Desktop app is 100% offline-first. Internet is only used when checking for new software updates or syncing."
    }
  }
};
