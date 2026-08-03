/*=========================================================
            CHAINLENS SCRIPT.JS
=========================================================*/

document.addEventListener("DOMContentLoaded", () => {

    initTheme();

    initNavbar();

    initSmoothScroll();

    initScrollReveal();

    initScrollTop();

    initRippleEffect();

    floatingAnimation();

});


/*=========================================================
                DARK / LIGHT MODE
=========================================================*/

function initTheme() {

    const toggle = document.getElementById("themeToggle");

    const body = document.body;

    if (localStorage.getItem("theme") === "light") {

        body.classList.add("light-mode");

        if(toggle){

            toggle.innerHTML =
            '<i class="fa-solid fa-sun"></i>';

        }

    }

    if(toggle){

        toggle.addEventListener("click", () => {

            body.classList.toggle("light-mode");

            if(body.classList.contains("light-mode")){

                toggle.innerHTML =
                '<i class="fa-solid fa-sun"></i>';

                localStorage.setItem("theme","light");

            }else{

                toggle.innerHTML =
                '<i class="fa-solid fa-moon"></i>';

                localStorage.setItem("theme","dark");

            }

        });

    }

}


/*=========================================================
                STICKY NAVBAR
=========================================================*/

function initNavbar(){

    const navbar = document.querySelector(".navbar");

    window.addEventListener("scroll",()=>{

        if(window.scrollY > 70){

            navbar.classList.add("sticky");

        }else{

            navbar.classList.remove("sticky");

        }

    });

}


/*=========================================================
            ACTIVE NAVIGATION LINK
=========================================================*/

const sections = document.querySelectorAll("section");

const navLinks = document.querySelectorAll(".nav-links a");

window.addEventListener("scroll",()=>{

    let current = "";

    sections.forEach(section=>{

        const sectionTop = section.offsetTop - 120;

        if(scrollY >= sectionTop){

            current = section.getAttribute("id");

        }

    });

    navLinks.forEach(link=>{

        link.classList.remove("active");

        if(link.getAttribute("href")==="#"+current){

            link.classList.add("active");

        }

    });

});


/*=========================================================
            SMOOTH SCROLL
=========================================================*/

function initSmoothScroll(){

    document.querySelectorAll('a[href^="#"]').forEach(anchor=>{

        anchor.addEventListener("click",function(e){

            const target=document.querySelector(this.getAttribute("href"));

            if(target){

                e.preventDefault();

                target.scrollIntoView({

                    behavior:"smooth"

                });

            }

        });

    });

}


/*=========================================================
            SCROLL REVEAL
=========================================================*/

function initScrollReveal(){

    const observer = new IntersectionObserver((entries)=>{

        entries.forEach(entry=>{

            if(entry.isIntersecting){

                entry.target.classList.add("show");

            }

        });

    },{

        threshold:0.15

    });

    document.querySelectorAll(

        ".feature-card,.stat-card,.timeline-card,.security,.cta,.dashboard"

    ).forEach(el=>{

        el.classList.add("hidden");

        observer.observe(el);

    });

}


/*=========================================================
            SCROLL TO TOP
=========================================================*/

const scrollBtn=document.createElement("button");

scrollBtn.className="scroll-top";

scrollBtn.innerHTML='<i class="fa-solid fa-arrow-up"></i>';

document.body.appendChild(scrollBtn);

window.addEventListener("scroll",()=>{

    if(window.scrollY>500){

        scrollBtn.classList.add("visible");

    }else{

        scrollBtn.classList.remove("visible");

    }

});

scrollBtn.addEventListener("click",()=>{

    window.scrollTo({

        top:0,

        behavior:"smooth"

    });

});


/*=========================================================
            FLOATING DASHBOARD
=========================================================*/

function floatingAnimation(){

    const dashboard=document.querySelector(".dashboard");

    if(!dashboard) return;

    let angle=0;

    setInterval(()=>{

        angle+=0.02;

        dashboard.style.transform=

        `translateY(${Math.sin(angle)*8}px)`;

    },30);

}


/*=========================================================
                RIPPLE EFFECT
=========================================================*/

function initRippleEffect(){

    document.querySelectorAll(

        ".primary-btn,.secondary-btn,.start-btn,.admin-btn,.user-btn"

    ).forEach(button=>{

        button.addEventListener("click",function(e){

            const circle=document.createElement("span");

            const diameter=Math.max(

                this.clientWidth,

                this.clientHeight

            );

            circle.style.width=

            circle.style.height=

            diameter+"px";

            circle.classList.add("ripple");

            const rect=this.getBoundingClientRect();

            circle.style.left=

            e.clientX-rect.left-diameter/2+"px";

            circle.style.top=

            e.clientY-rect.top-diameter/2+"px";

            const ripple=this.querySelector(".ripple");

            if(ripple){

                ripple.remove();

            }

            this.appendChild(circle);

        });

    });

}


/*=========================================================
                PAGE LOADER
=========================================================*/

window.addEventListener("load",()=>{

    document.body.classList.add("loaded");

});


/*=========================================================
                CONSOLE MESSAGE
=========================================================*/

console.log(

"%cChainLens",

"font-size:32px;color:#3B82F6;font-weight:bold;"

);

console.log(

"%cPayment Logging & Audit Infrastructure",

"font-size:14px;color:#06B6D4"

);

console.log(

"%cDeveloped by Atharv Ubale",

"font-size:14px;color:white"

);
/*=========================================================
        ANIMATED COUNTERS
=========================================================*/

function animateCounters() {

    const counters = document.querySelectorAll(".stat-card h2");

    const speed = 80;

    counters.forEach(counter => {

        const targetText = counter.innerText;

        const target = parseFloat(targetText.replace(/[^0-9.]/g, ""));

        if (isNaN(target)) return;

        let count = 0;

        const increment = target / speed;

        function updateCounter() {

            if (count < target) {

                count += increment;

                if (targetText.includes("$")) {

                    counter.innerText =
                        "$" + count.toFixed(1) + "M";

                }

                else if (targetText.includes("%")) {

                    counter.innerText =
                        count.toFixed(1) + "%";

                }

                else {

                    counter.innerText =
                        count.toFixed(2);

                }

                requestAnimationFrame(updateCounter);

            }

            else {

                counter.innerText = targetText;

            }

        }

        updateCounter();

    });

}

window.addEventListener("load", animateCounters);



/*=========================================================
        LIVE CLOCK
=========================================================*/

function updateClock() {

    const live = document.querySelector(".live");

    if (!live) return;

    const now = new Date();

    const time = now.toLocaleTimeString();

    live.innerHTML =
        `<span></span> LIVE | ${time}`;

}

setInterval(updateClock,1000);



/*=========================================================
        RANDOM TRANSACTION UPDATE
=========================================================*/

const merchants=[

"ALGO-W1021",

"ALGO-W4452",

"ALGO-W9841",

"ALGO-W3012",

"ALGO-W7128"

];

const statusList=[

"SUCCESS",

"SUCCESS",

"PENDING",

"FLAGGED"

];

function randomWallet(){

    return "0x"+

    Math.random()

    .toString(16)

    .substring(2,6)

    +"..."+

    Math.random()

    .toString(16)

    .substring(2,6);

}

function addTransaction(){

    const table=document.querySelector(".transactions tbody");

    if(!table) return;

    const row=document.createElement("tr");

    const amount=

    "$"+

    (Math.random()*90000+1000)

    .toFixed(0);

    const merchant=

    merchants[Math.floor(Math.random()*merchants.length)];

    const status=

    statusList[Math.floor(Math.random()*statusList.length)];

    row.innerHTML=`

        <td>${randomWallet()}</td>

        <td>${merchant}</td>

        <td>${amount}</td>

        <td>

            <span class="status ${status.toLowerCase()}">

            ${status}

            </span>

        </td>

        <td>

        ${status==="FLAGGED"?"High":"Low"}

        </td>

        <td>Just now</td>

    `;

    table.prepend(row);

    if(table.rows.length>8){

        table.deleteRow(table.rows.length-1);

    }

}

setInterval(addTransaction,6000);



/*=========================================================
        GRAPH ANIMATION
=========================================================*/

function animateBars(){

    document.querySelectorAll(".bars div").forEach(bar=>{

        const h=bar.style.height;

        bar.style.height="0";

        setTimeout(()=>{

            bar.style.height=h;

        },300);

    });

}

window.addEventListener("load",animateBars);



/*=========================================================
        BUTTON HOVER GLOW
=========================================================*/

document.querySelectorAll("button,a").forEach(btn=>{

    btn.addEventListener("mousemove",(e)=>{

        const rect=btn.getBoundingClientRect();

        btn.style.setProperty(

        "--x",

        `${e.clientX-rect.left}px`

        );

        btn.style.setProperty(

        "--y",

        `${e.clientY-rect.top}px`

        );

    });

});



/*=========================================================
        HERO PARALLAX
=========================================================*/

window.addEventListener("scroll",()=>{

    const hero=document.querySelector(".hero");

    if(hero){

        hero.style.transform=

        `translateY(${window.scrollY*0.08}px)`;

    }

});



/*=========================================================
        FLOATING DOTS
=========================================================*/

function floatingDots(){

    const dots=document.querySelectorAll(".hero-dot");

    dots.forEach((dot,index)=>{

        setInterval(()=>{

            dot.style.transform=

            `translateY(${Math.sin(Date.now()/600+index)*12}px)`;

        },30);

    });

}

floatingDots();



/*=========================================================
        TYPEWRITER EFFECT
=========================================================*/

const heading=document.querySelector(".hero h1");

if(heading){

    const original=heading.innerHTML;

    heading.innerHTML="";

    let i=0;

    const temp=document.createElement("div");

    temp.innerHTML=original;

    const text=temp.textContent;

    const interval=setInterval(()=>{

        heading.textContent=text.substring(0,i);

        i++;

        if(i>text.length){

            clearInterval(interval);

            heading.innerHTML=original;

        }

    },25);

}



/*=========================================================
        PAGE FADE-IN
=========================================================*/

document.body.style.opacity="0";

window.addEventListener("load",()=>{

    document.body.style.transition="opacity .8s ease";

    document.body.style.opacity="1";

});



/*=========================================================
        PARTICLE BACKGROUND
=========================================================*/

const grid=document.querySelector(".grid-bg");

if(grid){

    for(let i=0;i<25;i++){

        const p=document.createElement("span");

        p.className="particle";

        p.style.left=Math.random()*100+"%";

        p.style.top=Math.random()*100+"%";

        p.style.animationDuration=

        5+Math.random()*8+"s";

        grid.appendChild(p);

    }

}



/*=========================================================
        COMMAND CENTER REFRESH
=========================================================*/

setInterval(()=>{

    document.querySelectorAll(".stat-card").forEach(card=>{

        card.classList.add("pulse");

        setTimeout(()=>{

            card.classList.remove("pulse");

        },600);

    });

},5000);



/*=========================================================
        END OF SCRIPT
=========================================================*/

console.log(

"%cChainLens Ready",

"font-size:18px;color:#22c55e;font-weight:bold"

);