declare module 'pdf-parse' {
  function pdfParse(dataBuffer: Buffer): Promise<{
    numpages: number;
    numrender: number;
    info: any;
    metadata: any;
    version: string;
    text: string;
  }>;
  export = pdfParse;
}

declare module '@koa/multer' {
  const multer: any;
  export default multer;
}
