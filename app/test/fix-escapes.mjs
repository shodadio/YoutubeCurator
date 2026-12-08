import fs from 'node:fs';

// The parts of the route suite travelled through a transport that doubled a backslash-n in
// five places, and dropped the blank line between two test blocks. Both are put back here,
// once, on the joined file.
const file = 'app/test/server.test.js';
let text = fs.readFileSync(file, 'utf8');
text = text.split('\\\\n').join('\\n');
text = text.split("});\ntest('a video is saved").join("});\n\ntest('a video is saved");
fs.writeFileSync(file, text);
console.log('repaired');
