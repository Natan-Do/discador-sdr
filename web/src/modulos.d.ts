/** Imagens importadas pelo Vite viram a URL do arquivo no build (/assets/...). */
declare module '*.png' {
  const url: string;
  export default url;
}
